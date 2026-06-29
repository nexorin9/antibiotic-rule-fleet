"""Mock HIS Adapter。

为端到端 demo / 集成测试 / 单测提供脱敏样例事件：
- 默认从 seed/sample_events.jsonl 回放；
- 支持 inline load_events 注入（用于 test fixture）；
- 默认 ≥500 条规模（与 seed/sample_events.jsonl 的真实规模约定一致）。

样例事件字段（与 OrderEvent 对齐）：
    order_id, patient_pseudo_id, atc_code, prescriber_qual, order_ts, hospital_id

设计要点：
- 不发起任何外部 IO；纯内存 / 文件只读；
- 字段值遵循 seed 纪律：占位伪 ID（无真实住院号 / 批号）；
- 自带三类分布（pass / block / escalate）通过 atc_code + prescriber_qual 隐含：
  * pass: 非限制级 + 资格码匹配
  * block: 等级与资格码不匹配
  * escalate: 特殊级但 prescriber_qual=chief（边界用例）
"""
from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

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


# 默认样例数据目录（相对仓库根）：../../../../seed/sample_events.jsonl
_DEFAULT_SEED_CANDIDATES = (
    "seed/sample_events.jsonl",
    "../../seed/sample_events.jsonl",
    "../../../seed/sample_events.jsonl",
    "../../../../seed/sample_events.jsonl",
)


class MockHISAdapter(HISAdapter):
    adapter_type = "mock_his"

    def __init__(
        self,
        hospital_id: str,
        *,
        seed_path: Optional[str] = None,
        fetch_limit: int = 500,
        timeout_s: float = 5.0,
        on_parse_failure: Optional[OnFailureCallback] = None,
        on_fetch_failure: Optional[OnFailureCallback] = None,
    ) -> None:
        super().__init__(hospital_id, fetch_limit=fetch_limit, timeout_s=timeout_s)
        self.seed_path = seed_path
        self._events: List[Dict[str, Any]] = []
        self._loaded = False
        self._healthy = True
        # 失败回调（M3 · DLQ 接入点）
        self._on_parse_failure = on_parse_failure
        self._on_fetch_failure = on_fetch_failure

    # ---- 数据加载 ----
    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        if self.seed_path:
            path = Path(self.seed_path)
            if not path.is_file():
                raise AdapterConfigError(
                    f"seed_path 不存在：{path}",
                    adapter_type=self.adapter_type,
                )
            try:
                with path.open("r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        self._events.append(json.loads(line))
            except (OSError, json.JSONDecodeError) as exc:
                raise AdapterFetchError(
                    f"读取 seed 失败：{exc}",
                    adapter_type=self.adapter_type,
                    retriable=False,
                    cause=exc,
                ) from exc
        else:
            # 自动探测
            loaded = False
            for cand in _DEFAULT_SEED_CANDIDATES:
                p = Path(__file__).parent / cand
                if p.is_file():
                    try:
                        with p.open("r", encoding="utf-8") as f:
                            for line in f:
                                line = line.strip()
                                if not line:
                                    continue
                                self._events.append(json.loads(line))
                        loaded = True
                        break
                    except (OSError, json.JSONDecodeError) as exc:
                        logger.warning("读取 seed 失败 path=%s err=%s", p, exc)
                        continue
            if not loaded:
                # 兜底：生成内联 demo 事件（≥500 条不在此处保证；仅保证启动可用）
                logger.info("未找到 seed/sample_events.jsonl，使用内联 demo 数据")
                self._events = _inline_demo_events(self.hospital_id)
        self._loaded = True

    def load_events(self, events: List[Dict[str, Any]]) -> None:
        """显式注入事件（测试 / fixture 友好）。"""
        self._events = list(events)
        self._loaded = True

    # ---- fetch ----
    def fetch_orders_since(self, since: datetime) -> OrderEventBatch:
        self._ensure_loaded()
        events: List[OrderEvent] = []
        next_since = since
        truncated = False
        rows = []
        for r in self._events:
            ts = _coerce_dt(r.get("order_ts"))
            if ts is None:
                continue
            if ts > since:
                rows.append((ts, r))
        rows.sort(key=lambda x: x[0])
        if len(rows) > self.fetch_limit:
            truncated = True
            rows = rows[: self.fetch_limit]
        for ts, r in rows:
            try:
                evt = self._row_to_event(r)
            except AdapterParseError as exc:
                logger.warning(
                    "MockHIS 行解析失败 hospital_id=%s field=%s err=%s",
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

    # ---- 行 -> OrderEvent ----
    def _row_to_event(self, r: Dict[str, Any]) -> OrderEvent:
        order_id = str(r.get("order_id") or "").strip()
        patient_pseudo_id = str(r.get("patient_pseudo_id") or "").strip()
        atc_code = self._normalize_atc(r.get("atc_code"))
        prescriber_qual = self._normalize_qual(r.get("prescriber_qual"))
        order_ts = _coerce_dt(r.get("order_ts"))
        hospital_id = str(r.get("hospital_id") or self.hospital_id).strip()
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
                f"prescriber_qual 未识别：{r.get('prescriber_qual')!r}（归一后={prescriber_qual!r}）",
                adapter_type=self.adapter_type,
                field="prescriber_qual",
            )
        if order_ts is None:
            raise AdapterParseError(
                f"order_ts 缺失或格式非法：{r.get('order_ts')!r}",
                adapter_type=self.adapter_type,
                field="order_ts",
            )
        return OrderEvent(
            order_id=order_id,
            patient_pseudo_id=patient_pseudo_id,
            atc_code=atc_code,
            prescriber_qual=prescriber_qual,
            order_ts=order_ts,
            hospital_id=hospital_id,
            source_adapter=self.adapter_type,
            raw_payload=None,
            dose=r.get("dose"),
            route=r.get("route"),
        )

    # ---- push_alert ----
    def push_alert(self, order_id: str, alert: AlertPayload) -> bool:
        # mock：仅记录
        logger.info(
            "MockHIS push_alert hospital_id=%s order_id=%s decision=%s",
            self.hospital_id,
            order_id,
            alert.decision,
        )
        return True

    # ---- health / close ----
    def health(self) -> AdapterHealth:
        return AdapterHealth(
            available=self._healthy,
            latency_ms=0.0,
            last_check=datetime.now(tz=timezone.utc),
            detail=f"mock_his events={len(self._events)}",
        )

    def close(self) -> None:
        self._events = []
        self._loaded = False
        self._healthy = False


# ---- 工具 ----
def _coerce_dt(v: Any) -> Optional[datetime]:
    if v is None:
        return None
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return None
        for fmt in (
            "%Y-%m-%dT%H:%M:%S.%f%z",
            "%Y-%m-%dT%H:%M:%S%z",
            "%Y-%m-%dT%H:%M:%S.%f",
            "%Y-%m-%dT%H:%M:%S",
            "%Y-%m-%dT%H:%M",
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


def _inline_demo_events(hospital_id: str) -> List[Dict[str, Any]]:
    """最小内联 demo 数据（约 30 条），仅作为 seed 缺失时的兜底。"""
    base = datetime(2026, 6, 29, 8, 0, 0, tzinfo=timezone.utc)
    rows: List[Dict[str, Any]] = []
    qcycle = ["resident", "attending", "associate_chief", "chief", "infection_md"]
    acycle = ["J01CA00", "J01DD00", "J01DH00"]
    for i in range(30):
        rows.append(
            {
                "order_id": f"MOCK-{hospital_id}-{i:04d}",
                "patient_pseudo_id": f"<PAT_{i:04d}>",
                "atc_code": acycle[i % len(acycle)],
                "prescriber_qual": qcycle[i % len(qcycle)],
                "order_ts": (base + timedelta(minutes=i * 5)).isoformat(),
                "hospital_id": hospital_id,
                "dose": "0.5g",
                "route": "IV",
            }
        )
    return rows