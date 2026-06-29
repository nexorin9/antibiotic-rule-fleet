"""SQL 视图 Adapter。

连接占位视图 v_antibiotic_orders（schema 见 seed/view_schema.sql），
按 `order_ts > :since` 增量拉取抗菌药医嘱。

字段映射：
    order_id            <- v_antibiotic_orders.order_id
    patient_pseudo_id   <- v_antibiotic_orders.patient_pseudo_id
    atc_code            <- v_antibiotic_orders.atc_code
    prescriber_qual     <- v_antibiotic_orders.prescriber_qual（已归一）
    order_ts            <- v_antibiotic_orders.order_ts

设计要点：
- 使用 SQLAlchemy QueuePool（pool_size=5 / max_overflow=10）；
- 连接失败 / 查询超时 → 重试 3 次（指数退避）→ 抛 AdapterFetchError（上层入 DLQ）；
- 脱敏：patient_id_hash = SM3(patient_pseudo_id + SALT)（用 gmssl；不可用时降级 SHA256）；
- source="memory"：从 in-memory DataFrame 读取（demo / 单测，无需真实 DB）。
"""
from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from hashlib import sha256
from typing import Any, Callable, Dict, List, Optional, Tuple

from .base import (
    HISAdapter,
    OrderEvent,
    OrderEventBatch,
    AdapterHealth,
    AlertPayload,
    PRESCRIBER_QUAL_CODES,
)
from .errors import AdapterConfigError, AdapterFetchError, AdapterParseError

logger = logging.getLogger(__name__)

# DLQ 失败回调签名：(raw_payload: str, exc: BaseException) -> None
OnFailureCallback = Callable[[str, BaseException], None]


@dataclass
class SQLViewConfig:
    """SQL 视图 Adapter 配置。"""

    source: str = "memory"  # "memory" / "postgres"
    connection_url: Optional[str] = None  # 当 source="postgres"
    view_name: str = "v_antibiotic_orders"
    pool_size: int = 5
    max_overflow: int = 10
    pool_timeout_s: float = 5.0
    salt: str = "<DEFAULT_SALT_PLACEHOLDER>"  # 脱敏盐；生产应从 env 注入
    retry_attempts: int = 3
    retry_base_ms: int = 200


class SQLViewAdapter(HISAdapter):
    adapter_type = "sql_view"

    def __init__(
        self,
        hospital_id: str,
        *,
        config: Optional[SQLViewConfig] = None,
        fetch_limit: int = 500,
        timeout_s: float = 5.0,
        on_parse_failure: Optional[OnFailureCallback] = None,
        on_fetch_failure: Optional[OnFailureCallback] = None,
    ) -> None:
        super().__init__(hospital_id, fetch_limit=fetch_limit, timeout_s=timeout_s)
        self.config = config or SQLViewConfig()
        self._engine = None  # SQLAlchemy Engine，仅 source=postgres 时初始化
        self._memory_rows: List[Dict[str, Any]] = []  # memory source 测试钩子
        self._healthy = True
        # 失败回调（M3 · DLQ 接入点）
        self._on_parse_failure = on_parse_failure
        self._on_fetch_failure = on_fetch_failure

    def load_memory_rows(self, rows: List[Dict[str, Any]]) -> None:
        """注入内存行（demo / 单测）；列名与视图定义一致。"""
        expected_cols = {"order_id", "patient_pseudo_id", "atc_code", "prescriber_qual", "order_ts"}
        cleaned: List[Dict[str, Any]] = []
        for r in rows:
            if not isinstance(r, dict):
                raise AdapterConfigError(
                    f"row 非字典：{type(r).__name__}",
                    adapter_type=self.adapter_type,
                )
            missing = expected_cols - set(r.keys())
            if missing:
                raise AdapterConfigError(
                    f"row 缺列：{missing}",
                    adapter_type=self.adapter_type,
                )
            cleaned.append(r)
        self._memory_rows = cleaned

    # ---- 引擎初始化（懒加载）----
    def _ensure_engine(self):
        if self._engine is not None:
            return self._engine
        if not self.config.connection_url:
            raise AdapterConfigError(
                "postgres source 需要 connection_url",
                adapter_type=self.adapter_type,
            )
        try:
            from sqlalchemy import create_engine
            from sqlalchemy.pool import QueuePool
        except ImportError as exc:
            raise AdapterConfigError(
                f"SQLAlchemy 未安装：{exc}",
                adapter_type=self.adapter_type,
            ) from exc
        try:
            self._engine = create_engine(
                self.config.connection_url,
                poolclass=QueuePool,
                pool_size=self.config.pool_size,
                max_overflow=self.config.max_overflow,
                pool_timeout=self.config.pool_timeout_s,
                pool_pre_ping=True,
            )
        except Exception as exc:
            raise AdapterFetchError(
                f"创建连接池失败：{exc}",
                adapter_type=self.adapter_type,
                retriable=False,
                cause=exc,
            ) from exc
        return self._engine

    # ---- fetch ----
    def fetch_orders_since(self, since: datetime) -> OrderEventBatch:
        if self.config.source == "memory":
            return self._fetch_from_memory(since)
        if self.config.source == "postgres":
            return self._fetch_from_postgres(since)
        raise AdapterConfigError(
            f"未知 source：{self.config.source!r}",
            adapter_type=self.adapter_type,
        )

    def _fetch_from_memory(self, since: datetime) -> OrderEventBatch:
        events: List[OrderEvent] = []
        next_since = since
        truncated = False
        rows = [r for r in self._memory_rows if _to_dt(r["order_ts"]) > since]
        # 排序确保稳定
        rows.sort(key=lambda r: _to_dt(r["order_ts"]))
        if len(rows) > self.fetch_limit:
            truncated = True
            rows = rows[: self.fetch_limit]
        for r in rows:
            try:
                evt = self._row_to_event(r)
            except AdapterParseError as exc:
                logger.warning(
                    "SQL view 行解析失败 hospital_id=%s field=%s err=%s",
                    self.hospital_id,
                    exc.field,
                    exc,
                )
                if self._on_parse_failure is not None:
                    try:
                        self._on_parse_failure(json.dumps(r, ensure_ascii=False, default=str), exc)
                    except Exception as cb_exc:
                        logger.error("on_parse_failure 回调异常：%s", cb_exc)
                continue
            events.append(evt)
            if evt.order_ts > next_since:
                next_since = evt.order_ts
        return OrderEventBatch(events=events, next_since=next_since, truncated=truncated)

    def _fetch_from_postgres(self, since: datetime) -> OrderEventBatch:
        engine = self._ensure_engine()
        sql = (
            f"SELECT order_id, patient_pseudo_id, atc_code, prescriber_qual, order_ts "
            f"FROM {self.config.view_name} "
            f"WHERE order_ts > :since "
            f"ORDER BY order_ts ASC "
            f"LIMIT :limit"
        )
        params = {"since": since, "limit": self.fetch_limit}
        last_exc: Optional[BaseException] = None
        for attempt in range(1, self.config.retry_attempts + 1):
            try:
                events: List[OrderEvent] = []
                next_since = since
                truncated = False
                with engine.connect() as conn:
                    result = conn.exec_driver_sql(sql, params)
                    rows = result.fetchall()
                if len(rows) >= self.fetch_limit:
                    truncated = True
                for row in rows:
                    r = {
                        "order_id": row[0],
                        "patient_pseudo_id": row[1],
                        "atc_code": row[2],
                        "prescriber_qual": row[3],
                        "order_ts": row[4],
                    }
                    try:
                        evt = self._row_to_event(r)
                    except AdapterParseError as exc:
                        logger.warning(
                            "SQL view 行解析失败 hospital_id=%s field=%s err=%s",
                            self.hospital_id,
                            exc.field,
                            exc,
                        )
                        if self._on_parse_failure is not None:
                            try:
                                self._on_parse_failure(json.dumps(r, ensure_ascii=False, default=str), exc)
                            except Exception as cb_exc:
                                logger.error("on_parse_failure 回调异常：%s", cb_exc)
                        continue
                    events.append(evt)
                    if evt.order_ts > next_since:
                        next_since = evt.order_ts
                return OrderEventBatch(events=events, next_since=next_since, truncated=truncated)
            except Exception as exc:
                last_exc = exc
                logger.warning(
                    "SQL view 查询失败 attempt=%d/%d err=%s",
                    attempt,
                    self.config.retry_attempts,
                    exc,
                )
                # 指数退避
                if attempt < self.config.retry_attempts:
                    time.sleep((self.config.retry_base_ms / 1000.0) * (2 ** (attempt - 1)))
        # 用尽重试
        fetch_exc = AdapterFetchError(
            f"SQL view 查询失败，已重试 {self.config.retry_attempts} 次：{last_exc}",
            adapter_type=self.adapter_type,
            retriable=True,
            cause=last_exc,
        )
        if self._on_fetch_failure is not None and last_exc is not None:
            try:
                self._on_fetch_failure(str(last_exc), fetch_exc)
            except Exception as cb_exc:
                logger.error("on_fetch_failure 回调异常：%s", cb_exc)
        raise fetch_exc

    # ---- 行 -> OrderEvent ----
    def _row_to_event(self, row: Dict[str, Any]) -> OrderEvent:
        order_id = str(row.get("order_id") or "").strip()
        patient_pseudo_id = str(row.get("patient_pseudo_id") or "").strip()
        atc_code = self._normalize_atc(row.get("atc_code"))
        prescriber_qual = self._normalize_qual(row.get("prescriber_qual"))
        order_ts = _coerce_dt(row.get("order_ts"))

        if not order_id:
            raise AdapterParseError(
                "order_id 为空", adapter_type=self.adapter_type, field="order_id"
            )
        if not atc_code or not OrderEvent.atc5_is_valid(atc_code):
            raise AdapterParseError(
                f"atc_code 缺失或非法：{atc_code!r}",
                adapter_type=self.adapter_type,
                field="atc_code",
            )
        if prescriber_qual not in PRESCRIBER_QUAL_CODES:
            raise AdapterParseError(
                f"prescriber_qual 未识别：{row.get('prescriber_qual')!r}（归一后={prescriber_qual!r}）",
                adapter_type=self.adapter_type,
                field="prescriber_qual",
            )
        if order_ts is None:
            raise AdapterParseError(
                f"order_ts 缺失或格式非法：{row.get('order_ts')!r}",
                adapter_type=self.adapter_type,
                field="order_ts",
            )

        # 脱敏：输出 hash 而非原始 patient_pseudo_id
        patient_id_hash = self._hash_patient(patient_pseudo_id)

        return OrderEvent(
            order_id=order_id,
            patient_pseudo_id=patient_id_hash,
            atc_code=atc_code,
            prescriber_qual=prescriber_qual,
            order_ts=order_ts,
            hospital_id=self.hospital_id,
            source_adapter=self.adapter_type,
            raw_payload=None,
        )

    def _hash_patient(self, pseudo_id: str) -> str:
        """patient_pseudo_id + salt → SM3 摘要（不可用时降级 SHA256）。"""
        try:
            from gmssl import sm3, func  # type: ignore
            payload = func.bytes_to_list((self.config.salt + pseudo_id).encode("utf-8"))
            return sm3.sm3_hash(payload)
        except Exception:
            # 降级 SHA256（仅在 gmssl 不可用时）；在 README/审计文档说明此降级语义
            digest = sha256((self.config.salt + pseudo_id).encode("utf-8")).hexdigest()
            return f"sha256:{digest}"

    # ---- push_alert ----
    def push_alert(self, order_id: str, alert: AlertPayload) -> bool:
        # 真实生产：UPDATE v_antibiotic_orders SET alert_decision=:d WHERE order_id=:id
        logger.info(
            "SQL view push_alert dry-run hospital_id=%s order_id=%s decision=%s",
            self.hospital_id,
            order_id,
            alert.decision,
        )
        return True

    # ---- health / close ----
    def health(self) -> AdapterHealth:
        available = self._healthy
        latency_ms = 0.0
        if self._engine is not None:
            t0 = time.time()
            try:
                with self._engine.connect() as conn:
                    conn.exec_driver_sql("SELECT 1")
                latency_ms = (time.time() - t0) * 1000.0
            except Exception as exc:
                available = False
                return AdapterHealth(
                    available=False,
                    latency_ms=(time.time() - t0) * 1000.0,
                    last_check=datetime.now(tz=timezone.utc),
                    detail=f"ping failed: {exc}",
                )
        return AdapterHealth(
            available=available,
            latency_ms=latency_ms,
            last_check=datetime.now(tz=timezone.utc),
            detail=f"sql_view source={self.config.source}",
        )

    def close(self) -> None:
        if self._engine is not None:
            try:
                self._engine.dispose()
            except Exception:
                pass
            self._engine = None
        self._memory_rows = []
        self._healthy = False


# ---- 工具 ----
def _to_dt(v: Any) -> datetime:
    return _coerce_dt(v) or datetime.fromtimestamp(0, tz=timezone.utc)


def _coerce_dt(v: Any) -> Optional[datetime]:
    if v is None:
        return None
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return None
        # 常见格式
        for fmt in (
            "%Y-%m-%dT%H:%M:%S.%f%z",
            "%Y-%m-%dT%H:%M:%S%z",
            "%Y-%m-%dT%H:%M:%S.%f",
            "%Y-%m-%dT%H:%M:%S",
            "%Y-%m-%dT%H:%M",
            "%Y-%m-%dT%H",
            "%Y-%m-%d %H:%M:%S",
            "%Y-%m-%d %H:%M",
            "%Y-%m-%d",
        ):
            try:
                dt = datetime.strptime(s, fmt)
                return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
            except ValueError:
                continue
        return None
    return None