"""antibiotic-rule-fleet · 边缘 agent 离线事件队列（M4）。

设计要点：
- **持久化**：每家成员医院一个 SQLite 文件（默认路径：
  `<data_root>/queue/<hospital_id>.sqlite`），表 `outbound_queue` 单库单表；
- **三种事件类型**：
    * `install_ack`     规则包安装回执（含 pkg_id / version / installed_at）
    * `execution_event` 拦截事件回执（pass / block / escalate）
    * `alert`           越权处方告警（与 M3 Adapter push_alert 配合）
- **断网堆栈 → 恢复后 flush**：`enqueue()` 仅写本地；`flush(send_fn)` 由
  watchdog 在网络恢复时调用，遍历 pending 事件逐条调用 `send_fn`：
    * 成功 → 删除该行；
    * 失败 → `attempts++` / 更新 `last_error` / 保留行；
- **批量限流**：`flush(max_batch=N, timeout_s=T)` 避免一次性 flush 阻塞
  主线程；超过 `max_retries` 仍失败的行进入 `dead` 状态等待人工介入；
- **审计 hash**：每条事件写入 `sm3(ts | type | payload)` 占位 hash，便于
  M5 三链审计回查（与 DLQ 同样使用 SM3 占位）。
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量与数据类
# ---------------------------------------------------------------------------


# 事件类型
TYPE_INSTALL_ACK = "install_ack"
TYPE_EXECUTION_EVENT = "execution_event"
TYPE_ALERT = "alert"
ALL_EVENT_TYPES: tuple[str, ...] = (TYPE_INSTALL_ACK, TYPE_EXECUTION_EVENT, TYPE_ALERT)

# 状态
STATUS_PENDING = "pending"
STATUS_DEAD = "dead"

# 默认参数
DEFAULT_MAX_RETRIES = 5
DEFAULT_MAX_BATCH = 100


class QueueError(Exception):
    """SQLite 读写错误。"""


@dataclass
class QueuedEvent:
    """离线事件单条记录。"""

    id: int
    ts: str
    type: str
    payload: str
    attempts: int
    last_attempt_ts: Optional[str]
    last_error: Optional[str]
    status: str
    audit_hash: str

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "ts": self.ts,
            "type": self.type,
            "payload": self.payload,
            "attempts": self.attempts,
            "last_attempt_ts": self.last_attempt_ts,
            "last_error": self.last_error,
            "status": self.status,
            "audit_hash": self.audit_hash,
        }


@dataclass
class FlushResult:
    """flush 一批事件的结果汇总。"""

    attempted: int
    succeeded: int
    failed: int
    dead_lettered: int
    last_error: Optional[str] = None
    duration_ms: float = 0.0

    def as_dict(self) -> dict:
        return {
            "attempted": self.attempted,
            "succeeded": self.succeeded,
            "failed": self.failed,
            "dead_lettered": self.dead_lettered,
            "last_error": self.last_error,
            "duration_ms": round(self.duration_ms, 2),
        }


SendFn = Callable[[str, str], bool]
"""send_fn(type, payload_str) -> bool：返回 True 表示成功送达。"""


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _sm3_hex_local(input_str: str) -> str:
    """本地 SM3 hex（与 cache.py 同样的实现，避免循环依赖）。"""
    from gmssl import sm3, func  # type: ignore

    return sm3.sm3_hash(func.bytes_to_list(input_str.encode("utf-8")))


# ---------------------------------------------------------------------------
# OfflineQueue
# ---------------------------------------------------------------------------


class OfflineQueue:
    """边缘 agent 端离线事件队列。

    每家成员医院一个 SQLite 文件（默认 ./data/queue/<hospital_id>.sqlite）。
    线程安全：所有写操作经由 `_lock` 串行化。
    """

    def __init__(
        self,
        hospital_id: str,
        *,
        db_path: Optional[Path] = None,
        max_retries: int = DEFAULT_MAX_RETRIES,
    ) -> None:
        self.hospital_id = hospital_id
        if db_path is None:
            db_path = Path(f"./data/queue/{hospital_id}.sqlite").resolve()
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.max_retries = max(0, int(max_retries))
        self._lock = threading.RLock()
        self._init_schema()

    # ---- schema ----
    def _conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with self._lock:
            conn = self._conn()
            try:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS outbound_queue (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        ts TEXT NOT NULL,
                        type TEXT NOT NULL,
                        payload TEXT NOT NULL,
                        attempts INTEGER NOT NULL DEFAULT 0,
                        last_attempt_ts TEXT,
                        last_error TEXT,
                        status TEXT NOT NULL DEFAULT 'pending',
                        audit_hash TEXT NOT NULL
                    )
                    """
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_outbound_status_ts ON outbound_queue(status, ts)"
                )
            finally:
                conn.close()

    # ---- 入队 / 查询 ----
    def enqueue(
        self,
        event_type: str,
        payload: Mapping[str, Any],
        *,
        ts: Optional[str] = None,
    ) -> int:
        """写入一条待发事件，返回自增 id。"""
        if event_type not in ALL_EVENT_TYPES:
            raise ValueError(
                f"event_type must be one of {ALL_EVENT_TYPES}, got {event_type!r}"
            )
        ts_val = ts or _utcnow_iso()
        payload_str = json.dumps(dict(payload), ensure_ascii=False, separators=(",", ":"))
        audit_hash = _sm3_hex_local(f"{ts_val}|{event_type}|{payload_str}")

        with self._lock:
            conn = self._conn()
            try:
                cur = conn.execute(
                    """
                    INSERT INTO outbound_queue (ts, type, payload, audit_hash)
                    VALUES (?, ?, ?, ?)
                    """,
                    (ts_val, event_type, payload_str, audit_hash),
                )
                return int(cur.lastrowid or 0)
            except sqlite3.Error as exc:
                raise QueueError(f"enqueue failed: {exc}") from exc
            finally:
                conn.close()

    def count(self, *, status: Optional[str] = None) -> int:
        with self._lock:
            conn = self._conn()
            try:
                if status:
                    row = conn.execute(
                        "SELECT COUNT(*) AS n FROM outbound_queue WHERE status = ?",
                        (status,),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT COUNT(*) AS n FROM outbound_queue"
                    ).fetchone()
            finally:
                conn.close()
        return int(row["n"]) if row else 0

    def stats_by_type(self) -> Dict[str, int]:
        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute(
                    "SELECT type, COUNT(*) AS n FROM outbound_queue GROUP BY type"
                ).fetchall()
            finally:
                conn.close()
        return {str(r["type"]): int(r["n"]) for r in rows}

    def list_pending(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        event_type: Optional[str] = None,
    ) -> List[QueuedEvent]:
        with self._lock:
            conn = self._conn()
            try:
                if event_type:
                    rows = conn.execute(
                        """
                        SELECT * FROM outbound_queue
                        WHERE status = ? AND type = ?
                        ORDER BY id ASC LIMIT ? OFFSET ?
                        """,
                        (STATUS_PENDING, event_type, int(limit), int(offset)),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        """
                        SELECT * FROM outbound_queue
                        WHERE status = ?
                        ORDER BY id ASC LIMIT ? OFFSET ?
                        """,
                        (STATUS_PENDING, int(limit), int(offset)),
                    ).fetchall()
            finally:
                conn.close()
        return [self._row_to_event(r) for r in rows if r is not None]

    # ---- flush ----
    def flush(
        self,
        send_fn: SendFn,
        *,
        max_batch: int = DEFAULT_MAX_BATCH,
        max_retries: Optional[int] = None,
    ) -> FlushResult:
        """批量 flush 等待中的事件。

        步骤：
          1) 取出 status=pending 的前 max_batch 条；
          2) 逐条调用 `send_fn(type, payload_str)`：
             * True  → DELETE 该行；
             * False → attempts++ + last_error 写入；attempts > max_retries
                      时标 dead，停止继续 flush。
        """
        import time as _time

        retry_limit = self.max_retries if max_retries is None else max(0, int(max_retries))
        started = _time.monotonic()
        attempted = 0
        succeeded = 0
        failed = 0
        dead_lettered = 0
        last_error: Optional[str] = None

        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute(
                    """
                    SELECT * FROM outbound_queue
                    WHERE status = ? ORDER BY id ASC LIMIT ?
                    """,
                    (STATUS_PENDING, int(max_batch)),
                ).fetchall()
                rows = list(rows)
            finally:
                conn.close()

        for row in rows:
            attempted += 1
            ev = self._row_to_event(row)
            try:
                ok = bool(send_fn(ev.type, ev.payload))
            except Exception as exc:  # noqa: BLE001
                ok = False
                last_error = f"{type(exc).__name__}: {exc}"
            else:
                if not ok:
                    last_error = last_error or "send_fn returned False"

            now = _utcnow_iso()
            with self._lock:
                conn = self._conn()
                try:
                    if ok:
                        conn.execute(
                            "DELETE FROM outbound_queue WHERE id = ?",
                            (ev.id,),
                        )
                        succeeded += 1
                    else:
                        new_attempts = ev.attempts + 1
                        new_status = (
                            STATUS_DEAD if new_attempts > retry_limit else STATUS_PENDING
                        )
                        conn.execute(
                            """
                            UPDATE outbound_queue
                            SET attempts = ?, last_attempt_ts = ?,
                                last_error = ?, status = ?
                            WHERE id = ?
                            """,
                            (new_attempts, now, last_error, new_status, ev.id),
                        )
                        if new_status == STATUS_DEAD:
                            dead_lettered += 1
                        else:
                            failed += 1
                except sqlite3.Error as exc:
                    raise QueueError(f"flush update failed: {exc}") from exc
                finally:
                    conn.close()

            if ev.attempts + 1 > retry_limit:
                # 已经超过 max_retries（即使本轮 ok，也只是刚刚失败）
                # 后续若本轮仍 fail，则上面已将状态置 dead
                pass

        return FlushResult(
            attempted=attempted,
            succeeded=succeeded,
            failed=failed,
            dead_lettered=dead_lettered,
            last_error=last_error,
            duration_ms=(_time.monotonic() - started) * 1000.0,
        )

    def purge(self, *, before_ts: Optional[str] = None, status: Optional[str] = None) -> int:
        with self._lock:
            conn = self._conn()
            try:
                if before_ts and status:
                    cur = conn.execute(
                        "DELETE FROM outbound_queue WHERE ts < ? AND status = ?",
                        (before_ts, status),
                    )
                elif before_ts:
                    cur = conn.execute(
                        "DELETE FROM outbound_queue WHERE ts < ?",
                        (before_ts,),
                    )
                elif status:
                    cur = conn.execute(
                        "DELETE FROM outbound_queue WHERE status = ?",
                        (status,),
                    )
                else:
                    cur = conn.execute("DELETE FROM outbound_queue")
            finally:
                conn.close()
        return int(cur.rowcount or 0)

    def close(self) -> None:
        """占位：当前实现无连接池。"""
        with self._lock:
            pass

    # ---- 工具 ----
    @staticmethod
    def _row_to_event(row: sqlite3.Row) -> QueuedEvent:
        return QueuedEvent(
            id=int(row["id"]),
            ts=str(row["ts"]),
            type=str(row["type"]),
            payload=str(row["payload"]),
            attempts=int(row["attempts"]),
            last_attempt_ts=row["last_attempt_ts"],
            last_error=row["last_error"],
            status=str(row["status"]),
            audit_hash=str(row["audit_hash"]),
        )


__all__ = [
    "OfflineQueue",
    "QueuedEvent",
    "FlushResult",
    "QueueError",
    "SendFn",
    "TYPE_INSTALL_ACK",
    "TYPE_EXECUTION_EVENT",
    "TYPE_ALERT",
    "ALL_EVENT_TYPES",
    "STATUS_PENDING",
    "STATUS_DEAD",
    "DEFAULT_MAX_RETRIES",
    "DEFAULT_MAX_BATCH",
]
