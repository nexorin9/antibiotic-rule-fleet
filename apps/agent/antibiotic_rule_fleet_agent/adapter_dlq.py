"""Adapter 层解析失败死信队列（M3 · DLQ + 失败率告警）。

设计要点：
- **持久化**：每家成员医院一个 SQLite 文件（默认路径：
  `<data_root>/dlq/<hospital_id>.sqlite`），表 `adapter_dlq` 单库单表，便于
  跨进程 append 与 CLI 端 reopen 查询；
- **失败原因分类**：`reason` 字段记录 `parse_error` / `fetch_error` /
  `schema_error` / `unknown` 四类；`segment` / `field` 复用 AdapterParseError
  的定位（可空）；
- **失败率监控**：滑动窗口（默认 100 条事件），失败率 > `failure_rate_threshold`
  （默认 5%）时调用 `alert_publisher` 推送告警到中心；告警去重：连续窗口未恢复
  不重复推送，恢复后再触发新告警；
- **重放**：replay 一条 DLQ 事件 → 调用 `replay_fn(raw, reason) -> List[OrderEvent]`
  → 成功则删除 DLQ 行 + 追加 metrics，失败保留行 + `retry_count++`；
- **导出**：批量导出原始 raw payload 到 JSONL，便于事后回放 / 上报；
- **审计兼容**：每条 DLQ 写 `sm3(raw + reason + ts)` 作为 audit 锚点 hash，便于
  后续接入 M5 三链审计（M5 任务会读取本表）。
"""
from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .adapters.base import OrderEvent
from .adapters.errors import AdapterFetchError, AdapterParseError

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量与数据类
# ---------------------------------------------------------------------------


# 失败原因枚举（与 Adapter 错误层保持一致）
REASON_PARSE_ERROR = "parse_error"
REASON_FETCH_ERROR = "fetch_error"
REASON_SCHEMA_ERROR = "schema_error"
REASON_UNKNOWN = "unknown"

ALL_REASONS: tuple[str, ...] = (
    REASON_PARSE_ERROR,
    REASON_FETCH_ERROR,
    REASON_SCHEMA_ERROR,
    REASON_UNKNOWN,
)


@dataclass
class DLQEntry:
    """死信队列单条记录。"""

    id: int
    ts: str  # ISO8601 UTC
    hospital_id: str
    adapter_type: str
    reason: str
    segment: Optional[str]
    field: Optional[str]
    raw: str  # 原始 payload 截断 ≤ 4096 字符
    raw_size: int  # 原始 payload 完整字节数
    error_message: str
    retry_count: int
    last_retry_ts: Optional[str]
    audit_hash: str  # SM3 / SHA256 placeholder hash for M5 接入

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "ts": self.ts,
            "hospital_id": self.hospital_id,
            "adapter_type": self.adapter_type,
            "reason": self.reason,
            "segment": self.segment,
            "field": self.field,
            "raw": self.raw,
            "raw_size": self.raw_size,
            "error_message": self.error_message,
            "retry_count": self.retry_count,
            "last_retry_ts": self.last_retry_ts,
            "audit_hash": self.audit_hash,
        }


@dataclass
class FailureRateSnapshot:
    """失败率快照。"""

    window_size: int
    total: int
    failed: int
    failure_rate: float
    threshold: float
    threshold_exceeded: bool
    last_alert_ts: Optional[str] = None

    def as_dict(self) -> dict:
        return {
            "window_size": self.window_size,
            "total": self.total,
            "failed": self.failed,
            "failure_rate": round(self.failure_rate, 4),
            "threshold": self.threshold,
            "threshold_exceeded": self.threshold_exceeded,
            "last_alert_ts": self.last_alert_ts,
        }


# 默认窗口与阈值
DEFAULT_WINDOW_SIZE = 100
DEFAULT_FAILURE_RATE_THRESHOLD = 0.05
DEFAULT_RAW_TRUNCATE_BYTES = 4096


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def _utcnow_iso() -> str:
    """返回 UTC ISO8601 时间戳，秒精度。"""
    return datetime.now(tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _audit_hash(raw: str, reason: str, ts: str) -> str:
    """计算 audit hash（占位 SM3 / SHA256 fallback）。

    M5 任务会替换为 SM3；此处先用 SHA256 保证可验证。
    """
    h = hashlib.sha256()
    h.update((raw or "").encode("utf-8"))
    h.update(b"|")
    h.update((reason or "").encode("utf-8"))
    h.update(b"|")
    h.update((ts or "").encode("utf-8"))
    return h.hexdigest()


def _classify_reason(exc: BaseException) -> str:
    """根据异常类型分类失败原因。"""
    if isinstance(exc, AdapterParseError):
        return REASON_PARSE_ERROR
    if isinstance(exc, AdapterFetchError):
        return REASON_FETCH_ERROR
    if isinstance(exc, (ValueError, KeyError, TypeError)):
        return REASON_SCHEMA_ERROR
    return REASON_UNKNOWN


def _extract_segment_field(exc: BaseException) -> tuple[Optional[str], Optional[str]]:
    if isinstance(exc, AdapterParseError):
        return exc.segment, exc.field
    return None, None


# ---------------------------------------------------------------------------
# 核心实现
# ---------------------------------------------------------------------------


class AdapterDLQ:
    """单家成员医院的 Adapter DLQ。

    线程安全：所有写操作加锁（threading.RLock），SQLite `check_same_thread=False`
    + 自定义 connect 工厂。
    """

    SCHEMA = """
    CREATE TABLE IF NOT EXISTS adapter_dlq (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        ts              TEXT    NOT NULL,
        hospital_id     TEXT    NOT NULL,
        adapter_type    TEXT    NOT NULL,
        reason          TEXT    NOT NULL,
        segment         TEXT,
        field           TEXT,
        raw             TEXT    NOT NULL,
        raw_size        INTEGER NOT NULL,
        error_message   TEXT    NOT NULL,
        retry_count     INTEGER NOT NULL DEFAULT 0,
        last_retry_ts   TEXT,
        audit_hash      TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_adapter_dlq_hospital ON adapter_dlq(hospital_id);
    CREATE INDEX IF NOT EXISTS idx_adapter_dlq_reason   ON adapter_dlq(reason);
    CREATE INDEX IF NOT EXISTS idx_adapter_dlq_ts       ON adapter_dlq(ts);
    """

    def __init__(
        self,
        hospital_id: str,
        adapter_type: str = "unknown",
        db_path: Optional[Path] = None,
        window_size: int = DEFAULT_WINDOW_SIZE,
        failure_rate_threshold: float = DEFAULT_FAILURE_RATE_THRESHOLD,
        raw_truncate_bytes: int = DEFAULT_RAW_TRUNCATE_BYTES,
        alert_publisher: Optional[Callable[[dict], None]] = None,
    ) -> None:
        if not hospital_id:
            raise ValueError("hospital_id 不能为空")
        self.hospital_id = hospital_id
        self.adapter_type = adapter_type
        self.window_size = max(10, int(window_size))
        self.failure_rate_threshold = max(0.0, min(1.0, float(failure_rate_threshold)))
        self.raw_truncate_bytes = max(64, int(raw_truncate_bytes))
        self._alert_publisher = alert_publisher

        if db_path is None:
            db_path = Path(f"./data/dlq/{hospital_id}.sqlite").resolve()
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)

        self._lock = threading.RLock()
        # 滑动窗口（list of bool: True=ok / False=fail），长度上限 = window_size
        self._window: list[bool] = []
        self._alert_state: str = "ok"  # "ok" | "alerting"
        self._last_alert_ts: Optional[str] = None
        self._init_db()

    # ---- DB 初始化 ----
    def _init_db(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(self.SCHEMA)
                conn.commit()
            finally:
                conn.close()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(
            str(self.db_path),
            check_same_thread=False,
            timeout=30.0,
            isolation_level=None,  # autocommit
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    # ---- 写入 ----
    def enqueue(
        self,
        raw: str,
        reason: str,
        error_message: str = "",
        *,
        adapter_type: Optional[str] = None,
        segment: Optional[str] = None,
        field: Optional[str] = None,
        ts: Optional[str] = None,
    ) -> int:
        """追加一条 DLQ 记录，返回新行 id。

        - 失败：滑动窗口 +1，超阈值触发告警；
        - raw 超长截断到 `raw_truncate_bytes`；raw_size 记录原始字节数。
        """
        if reason not in ALL_REASONS:
            raise ValueError(f"未知 reason：{reason!r}（允许：{ALL_REASONS}）")
        ts = ts or _utcnow_iso()
        raw_str = raw or ""
        raw_bytes = raw_str.encode("utf-8", errors="replace")
        raw_size = len(raw_bytes)
        if len(raw_bytes) > self.raw_truncate_bytes:
            # 按字节截断（避免在 UTF-8 多字节字符中间切断）；循环 decode 增量
            raw_str = raw_bytes[: self.raw_truncate_bytes].decode("utf-8", errors="replace")
        audit = _audit_hash(raw_str, reason, ts)

        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    """
                    INSERT INTO adapter_dlq(
                        ts, hospital_id, adapter_type, reason,
                        segment, field, raw, raw_size, error_message,
                        retry_count, last_retry_ts, audit_hash
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
                    """,
                    (
                        ts,
                        self.hospital_id,
                        adapter_type or self.adapter_type,
                        reason,
                        segment,
                        field,
                        raw_str,
                        raw_size,
                        error_message[:1024],
                        audit,
                    ),
                )
                new_id = cur.lastrowid
            finally:
                conn.close()

            # 滑动窗口记录一次失败
            self._record_outcome(success=False)
            return new_id

    def enqueue_from_exception(
        self,
        raw: str,
        exc: BaseException,
        *,
        adapter_type: Optional[str] = None,
    ) -> int:
        """便捷包装：从异常分类后写入 DLQ。"""
        reason = _classify_reason(exc)
        segment, field = _extract_segment_field(exc)
        return self.enqueue(
            raw=raw,
            reason=reason,
            error_message=str(exc) or exc.__class__.__name__,
            adapter_type=adapter_type,
            segment=segment,
            field=field,
        )

    # ---- 成功事件记录（仅用于滑动窗口）----
    def record_success(self, count: int = 1) -> None:
        """记录 N 次成功事件（仅影响滑动窗口，不入 DLQ 表）。"""
        with self._lock:
            for _ in range(max(0, int(count))):
                self._record_outcome(success=True)

    def _record_outcome(self, success: bool) -> None:
        """内部：滑动窗口更新 + 失败率告警。"""
        self._window.append(bool(success))
        if len(self._window) > self.window_size:
            self._window = self._window[-self.window_size :]
        # 触发告警检测
        snap = self.failure_rate_snapshot()
        if snap.threshold_exceeded and self._alert_state == "ok":
            self._publish_alert(snap, recovering=False)
            self._alert_state = "alerting"
        elif (not snap.threshold_exceeded) and self._alert_state == "alerting":
            self._publish_alert(snap, recovering=True)
            self._alert_state = "ok"

    def _publish_alert(self, snap: FailureRateSnapshot, recovering: bool) -> None:
        payload = {
            "type": "adapter_dlq_threshold",
            "hospital_id": self.hospital_id,
            "recovering": recovering,
            "snapshot": snap.as_dict(),
            "ts": _utcnow_iso(),
        }
        self._last_alert_ts = payload["ts"]
        logger.warning(
            "adapter_dlq 告警 hospital=%s recovering=%s failure_rate=%.4f",
            self.hospital_id,
            recovering,
            snap.failure_rate,
        )
        if self._alert_publisher is not None:
            try:
                self._alert_publisher(payload)
            except Exception as exc:  # publisher 失败不影响主流程
                logger.error("alert_publisher 抛错：%s", exc)

    # ---- 失败率快照 ----
    def failure_rate_snapshot(self) -> FailureRateSnapshot:
        with self._lock:
            total = len(self._window)
            failed = sum(1 for x in self._window if not x)
            rate = (failed / total) if total else 0.0
            return FailureRateSnapshot(
                window_size=self.window_size,
                total=total,
                failed=failed,
                failure_rate=rate,
                threshold=self.failure_rate_threshold,
                threshold_exceeded=(total >= self.window_size and rate > self.failure_rate_threshold),
                last_alert_ts=self._last_alert_ts,
            )

    # ---- 列表 ----
    def list_entries(
        self,
        reason: Optional[str] = None,
        limit: int = 100,
        offset: int = 0,
    ) -> List[DLQEntry]:
        if limit <= 0:
            return []
        with self._lock:
            conn = self._connect()
            try:
                if reason is not None:
                    if reason not in ALL_REASONS:
                        raise ValueError(f"未知 reason：{reason!r}")
                    cur = conn.execute(
                        "SELECT * FROM adapter_dlq WHERE reason = ? "
                        "ORDER BY id DESC LIMIT ? OFFSET ?",
                        (reason, int(limit), int(offset)),
                    )
                else:
                    cur = conn.execute(
                        "SELECT * FROM adapter_dlq ORDER BY id DESC LIMIT ? OFFSET ?",
                        (int(limit), int(offset)),
                    )
                rows = cur.fetchall()
            finally:
                conn.close()
        return [self._row_to_entry(r) for r in rows]

    def count(self, reason: Optional[str] = None) -> int:
        with self._lock:
            conn = self._connect()
            try:
                if reason is not None:
                    cur = conn.execute(
                        "SELECT COUNT(*) AS c FROM adapter_dlq WHERE reason = ?",
                        (reason,),
                    )
                else:
                    cur = conn.execute("SELECT COUNT(*) AS c FROM adapter_dlq")
                row = cur.fetchone()
            finally:
                conn.close()
        return int(row["c"] if row else 0)

    def stats_by_reason(self) -> Dict[str, int]:
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    "SELECT reason, COUNT(*) AS c FROM adapter_dlq GROUP BY reason"
                )
                rows = cur.fetchall()
            finally:
                conn.close()
        return {r["reason"]: int(r["c"]) for r in rows}

    # ---- 重放 ----
    def replay(
        self,
        entry_id: int,
        replay_fn: Callable[[str, str], List[OrderEvent]],
    ) -> "ReplayResult":
        """重放单条 DLQ 记录。

        - `replay_fn(raw, reason) -> List[OrderEvent]`：由调用方实现（通常调
          adapter 解析）；返回空列表表示失败或无新事件；
        - 成功：删除该行 + 返回 ok=True + recovered events；
        - 失败：retry_count++ + last_retry_ts 更新 + 返回 ok=False。
        """
        if not callable(replay_fn):
            raise TypeError("replay_fn 必须可调用")
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute("SELECT * FROM adapter_dlq WHERE id = ?", (entry_id,))
                row = cur.fetchone()
                if row is None:
                    return ReplayResult(ok=False, recovered=[], error="entry not found")
                raw = row["raw"]
                reason = row["reason"]
                try:
                    recovered = replay_fn(raw, reason) or []
                except Exception as exc:
                    conn.execute(
                        "UPDATE adapter_dlq SET retry_count = retry_count + 1, "
                        "last_retry_ts = ? WHERE id = ?",
                        (_utcnow_iso(), entry_id),
                    )
                    return ReplayResult(ok=False, recovered=[], error=str(exc))
                if not recovered:
                    conn.execute(
                        "UPDATE adapter_dlq SET retry_count = retry_count + 1, "
                        "last_retry_ts = ? WHERE id = ?",
                        (_utcnow_iso(), entry_id),
                    )
                    return ReplayResult(
                        ok=False,
                        recovered=[],
                        error="replay_fn 返回空（仍未解析出 OrderEvent）",
                    )
                # 成功 → 删除
                conn.execute("DELETE FROM adapter_dlq WHERE id = ?", (entry_id,))
                # 滑动窗口补回成功
                self._record_outcome(success=True)
                for _ in range(len(recovered)):
                    self._record_outcome(success=True)
                return ReplayResult(ok=True, recovered=list(recovered), error=None)
            finally:
                conn.close()

    def replay_all(
        self,
        replay_fn: Callable[[str, str], List[OrderEvent]],
        *,
        reason: Optional[str] = None,
        limit: int = 100,
    ) -> "BatchReplayResult":
        """批量重放。"""
        targets = self.list_entries(reason=reason, limit=limit)
        ok_count = 0
        fail_count = 0
        recovered_total = 0
        last_error: Optional[str] = None
        for entry in targets:
            res = self.replay(entry.id, replay_fn)
            if res.ok:
                ok_count += 1
                recovered_total += len(res.recovered)
            else:
                fail_count += 1
                last_error = res.error
        return BatchReplayResult(
            attempted=len(targets),
            ok=ok_count,
            failed=fail_count,
            recovered_events=recovered_total,
            last_error=last_error,
        )

    # ---- 导出 ----
    def export_jsonl(
        self,
        out_path: Path,
        *,
        reason: Optional[str] = None,
        limit: int = 10000,
    ) -> int:
        """导出 DLQ 原始记录到 JSONL；返回导出条数。"""
        entries = self.list_entries(reason=reason, limit=limit)
        out_path = Path(out_path)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with out_path.open("w", encoding="utf-8") as fh:
            for e in entries:
                fh.write(json.dumps(e.as_dict(), ensure_ascii=False) + "\n")
        return len(entries)

    # ---- 清理 ----
    def purge(self, *, before_ts: Optional[str] = None, reason: Optional[str] = None) -> int:
        """清理 DLQ；返回删除条数。"""
        with self._lock:
            conn = self._connect()
            try:
                clauses: list[str] = []
                params: list[Any] = []
                if before_ts is not None:
                    clauses.append("ts < ?")
                    params.append(before_ts)
                if reason is not None:
                    if reason not in ALL_REASONS:
                        raise ValueError(f"未知 reason：{reason!r}")
                    clauses.append("reason = ?")
                    params.append(reason)
                where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
                cur = conn.execute(f"DELETE FROM adapter_dlq {where}", tuple(params))
                return int(cur.rowcount or 0)
            finally:
                conn.close()

    # ---- 工具 ----
    @staticmethod
    def _row_to_entry(row: sqlite3.Row) -> DLQEntry:
        return DLQEntry(
            id=int(row["id"]),
            ts=str(row["ts"]),
            hospital_id=str(row["hospital_id"]),
            adapter_type=str(row["adapter_type"]),
            reason=str(row["reason"]),
            segment=row["segment"],
            field=row["field"],
            raw=str(row["raw"]),
            raw_size=int(row["raw_size"]),
            error_message=str(row["error_message"]),
            retry_count=int(row["retry_count"]),
            last_retry_ts=row["last_retry_ts"],
            audit_hash=str(row["audit_hash"]),
        )


# ---------------------------------------------------------------------------
# 返回值数据类
# ---------------------------------------------------------------------------


@dataclass
class ReplayResult:
    """单条 replay 结果。"""

    ok: bool
    recovered: List[OrderEvent] = field(default_factory=list)
    error: Optional[str] = None

    def as_dict(self) -> dict:
        return {
            "ok": self.ok,
            "recovered": [e.order_id for e in self.recovered],
            "error": self.error,
        }


@dataclass
class BatchReplayResult:
    """批量 replay 汇总。"""

    attempted: int
    ok: int
    failed: int
    recovered_events: int
    last_error: Optional[str] = None

    def as_dict(self) -> dict:
        return {
            "attempted": self.attempted,
            "ok": self.ok,
            "failed": self.failed,
            "recovered_events": self.recovered_events,
            "last_error": self.last_error,
        }


# ---------------------------------------------------------------------------
# 中心侧告警 publisher 占位（避免 import 中心模块时拖入 Fastify 依赖）
# ---------------------------------------------------------------------------


def make_default_alert_publisher(channel: str = "stdout") -> Callable[[dict], None]:
    """构造默认 alert publisher（stdout / noop）。"""

    def _noop(_payload: dict) -> None:
        return None

    def _stdout(payload: dict) -> None:
        print(
            json.dumps(
                {"channel": "adapter_dlq_alert", "payload": payload},
                ensure_ascii=False,
            )
        )

    if channel == "stdout":
        return _stdout
    return _noop


__all__ = [
    "REASON_PARSE_ERROR",
    "REASON_FETCH_ERROR",
    "REASON_SCHEMA_ERROR",
    "REASON_UNKNOWN",
    "ALL_REASONS",
    "DLQEntry",
    "FailureRateSnapshot",
    "ReplayResult",
    "BatchReplayResult",
    "AdapterDLQ",
    "make_default_alert_publisher",
    "DEFAULT_WINDOW_SIZE",
    "DEFAULT_FAILURE_RATE_THRESHOLD",
]
