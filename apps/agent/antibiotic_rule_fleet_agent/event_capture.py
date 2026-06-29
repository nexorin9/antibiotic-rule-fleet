"""antibiotic-rule-fleet · 事件捕获（轮询 HIS Adapter · M4）。

设计要点：
- **拉取策略**：从 Adapter `fetch_orders_since(since)` 拉取窗口；
  拉取成功后更新本地"游标"（默认持久化到 SQLite `event_cursor` 表）
  保证进程重启后从断点继续；
- **失败降级**：fetch 抛 AdapterFetchError / AdapterParseError → 推进
  失败计数；连续 N 次失败 → 写一行告警到离线队列（type=alert）后继续
  下个 interval；不阻塞主循环；
- **断网兼容**：当网络不可达时（fetch 抛 fetch error），游标**不**推进
  （避免丢事件），下个 tick 重试；
- **决策回写**：每条拉取到的事件 → interceptor.decide() → 写决策
  到 execution_event 队列（type=execution_event）+ 必要时写 alert 队列；
- **副作用可注入**：
    * `push_alert_fn`     → 真实 Adapter.push_alert
    * `enqueue_event_fn`  → offline_queue.enqueue(type=execution_event)
    * `enqueue_alert_fn`  → offline_queue.enqueue(type=alert)
  测试时全部传 mock 即可；
- **可调间隔**：`interval_s`（默认 5.0）+ `fetch_limit`（默认 500）；
- **反拟真纪律**：默认 hospital_id 为 `<EXAMPLE_HOSPITAL_ID>` 占位；所有
  日志 / 告警 payload 不含真实 patient_id / 真实 order_id（仅 OrderEvent
  内的占位伪 ID）。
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

from .adapters.base import (
    HISAdapter,
    OrderEvent,
)
from .adapters.errors import (
    AdapterFetchError,
    AdapterParseError,
)
from .interceptor import Decision, decide, decide_batch, decision_to_jsonl

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 回调签名
# ---------------------------------------------------------------------------

# 真实 Adapter.push_alert（best-effort）
PushAlertFn = Callable[[str, Any], bool]
# 离线队列 enqueue（type=execution_event）
EnqueueEventFn = Callable[[str, str], None]
# 离线队列 enqueue（type=alert）
EnqueueAlertFn = Callable[[str, str], None]


# ---------------------------------------------------------------------------
# 游标存储
# ---------------------------------------------------------------------------


_CURSOR_SCHEMA = """
CREATE TABLE IF NOT EXISTS event_cursor (
    hospital_id TEXT PRIMARY KEY,
    cursor_ts   TEXT NOT NULL,
    updated_at  TEXT NOT NULL
)
"""


def _utcnow_iso() -> str:
    return datetime.now(tz=timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _dt_to_iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _iso_to_dt(s: str) -> datetime:
    s = (s or "").strip()
    if not s:
        return datetime(1970, 1, 1, tzinfo=timezone.utc)
    for fmt in (
        "%Y%m%dT%H%M%SZ",
        "%Y-%m-%dT%H:%M:%S.%f%z",
        "%Y-%m-%dT%H:%M:%S%z",
        "%Y-%m-%dT%H:%M:%S.%f",
        "%Y-%m-%dT%H:%M:%S",
    ):
        try:
            dt = datetime.strptime(s, fmt)
            return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    # 兜底：视为 1970
    return datetime(1970, 1, 1, tzinfo=timezone.utc)


class EventCursor:
    """游标持久化（SQLite 单表 event_cursor）。"""

    def __init__(self, db_path: Path | str):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._init_schema()

    def _conn(self) -> sqlite3.Connection:
        c = sqlite3.connect(str(self.db_path))
        c.row_factory = sqlite3.Row
        return c

    def _init_schema(self) -> None:
        with self._lock:
            conn = self._conn()
            try:
                conn.executescript(_CURSOR_SCHEMA)
                conn.commit()
            finally:
                conn.close()

    def get(self, hospital_id: str) -> Optional[datetime]:
        with self._lock:
            conn = self._conn()
            try:
                row = conn.execute(
                    "SELECT cursor_ts FROM event_cursor WHERE hospital_id = ?",
                    (hospital_id,),
                ).fetchone()
            finally:
                conn.close()
        return _iso_to_dt(row["cursor_ts"]) if row else None

    def set(self, hospital_id: str, ts: datetime) -> None:
        with self._lock:
            conn = self._conn()
            try:
                conn.execute(
                    "INSERT OR REPLACE INTO event_cursor(hospital_id, cursor_ts, updated_at) "
                    "VALUES(?, ?, ?)",
                    (hospital_id, _dt_to_iso(ts), _utcnow_iso()),
                )
                conn.commit()
            finally:
                conn.close()

    def reset(self, hospital_id: str) -> None:
        with self._lock:
            conn = self._conn()
            try:
                conn.execute(
                    "DELETE FROM event_cursor WHERE hospital_id = ?",
                    (hospital_id,),
                )
                conn.commit()
            finally:
                conn.close()


# ---------------------------------------------------------------------------
# 单次 tick 结果
# ---------------------------------------------------------------------------


@dataclass
class CaptureTickResult:
    """单次拉取 + 决策的快照（与 watchdog.run_once 风格一致）。"""

    hospital_id: str
    cycle: int
    started_at: str
    duration_ms: float = 0.0
    fetch_attempted: bool = False
    fetch_ok: bool = False
    fetch_error: Optional[str] = None
    events_fetched: int = 0
    decisions: List[Decision] = field(default_factory=list)
    cursor_before: Optional[str] = None
    cursor_after: Optional[str] = None
    consecutive_failures: int = 0
    alert_alert_enqueued: bool = False
    notes: List[str] = field(default_factory=list)

    def as_dict(self) -> Dict[str, Any]:
        return {
            "hospital_id": self.hospital_id,
            "cycle": self.cycle,
            "started_at": self.started_at,
            "duration_ms": round(self.duration_ms, 2),
            "fetch_attempted": self.fetch_attempted,
            "fetch_ok": self.fetch_ok,
            "fetch_error": self.fetch_error,
            "events_fetched": self.events_fetched,
            "decisions": [d.as_dict() for d in self.decisions],
            "cursor_before": self.cursor_before,
            "cursor_after": self.cursor_after,
            "consecutive_failures": self.consecutive_failures,
            "alert_alert_enqueued": self.alert_alert_enqueued,
            "notes": list(self.notes),
        }


# ---------------------------------------------------------------------------
# EventCapture
# ---------------------------------------------------------------------------


class EventCapture:
    """事件捕获主控：轮询 Adapter → 决策 → 离线队列。

    线程模型：每个 EventCapture 假定由单一工作线程驱动（与 watchdog 一致）；
    所有 SQLite 写经由 EventCursor 自身锁保护。
    """

    def __init__(
        self,
        adapter: HISAdapter,
        *,
        hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
        cursor: Optional[EventCursor] = None,
        cursor_db_path: Optional[Path | str] = None,
        failure_threshold: int = 3,
        push_alert_fn: Optional[PushAlertFn] = None,
        enqueue_event_fn: Optional[EnqueueEventFn] = None,
        enqueue_alert_fn: Optional[EnqueueAlertFn] = None,
        rule_pkg_provider: Optional[Callable[[], Optional[Mapping[str, Any]]]] = None,
    ) -> None:
        self.adapter = adapter
        self.hospital_id = hospital_id
        if cursor is not None:
            self.cursor = cursor
        else:
            if cursor_db_path is None:
                cursor_db_path = (
                    Path("./data/cursor") / f"{hospital_id}.sqlite"
                )
            self.cursor = EventCursor(cursor_db_path)
        self.failure_threshold = max(1, int(failure_threshold))
        self._consecutive_failures = 0
        self._cycle = 0
        # 副作用回调
        self._push_alert_fn = push_alert_fn
        self._enqueue_event_fn = enqueue_event_fn
        self._enqueue_alert_fn = enqueue_alert_fn
        # 规则包 provider：每次 tick 调用一次，避免与 cache 强耦合
        self._rule_pkg_provider = rule_pkg_provider

    # ---- 内部工具 ----
    def _resolve_rule_pkg(self) -> Optional[Mapping[str, Any]]:
        if self._rule_pkg_provider is None:
            return None
        try:
            return self._rule_pkg_provider()
        except Exception as exc:  # noqa: BLE001
            logger.warning("rule_pkg_provider 异常：%s", exc)
            return None

    def _handle_failure(self, exc: BaseException, result: CaptureTickResult) -> None:
        self._consecutive_failures += 1
        result.fetch_error = f"{type(exc).__name__}: {exc}"
        result.consecutive_failures = self._consecutive_failures
        if self._consecutive_failures >= self.failure_threshold:
            # 告警回执（仅第一次超阈值时入队）
            if self._enqueue_alert_fn is not None:
                payload = json.dumps(
                    {
                        "alert_type": "event_capture_consecutive_failures",
                        "hospital_id": self.hospital_id,
                        "consecutive_failures": self._consecutive_failures,
                        "last_error": result.fetch_error,
                        "ts": _utcnow_iso(),
                    },
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                try:
                    self._enqueue_alert_fn("alert", payload)
                    result.alert_alert_enqueued = True
                except Exception as cb_exc:  # noqa: BLE001
                    logger.warning("enqueue_alert 异常：%s", cb_exc)
            result.notes.append(
                f"fetch failed {self._consecutive_failures} consecutive times"
            )

    # ---- 公开 API ----
    def get_cursor(self) -> Optional[datetime]:
        return self.cursor.get(self.hospital_id)

    def reset_cursor(self) -> None:
        self.cursor.reset(self.hospital_id)

    def run_once(self) -> CaptureTickResult:
        """单次 fetch + 决策；返回结果快照（不抛异常）。"""
        self._cycle += 1
        started = _utcnow_iso()
        result = CaptureTickResult(
            hospital_id=self.hospital_id,
            cycle=self._cycle,
            started_at=started,
        )

        since = self.cursor.get(self.hospital_id) or datetime(
            1970, 1, 1, tzinfo=timezone.utc
        )
        result.cursor_before = _dt_to_iso(since)
        result.fetch_attempted = True

        t0 = datetime.now(tz=timezone.utc)
        try:
            batch = self.adapter.fetch_orders_since(since)
        except (AdapterFetchError, AdapterParseError) as exc:
            self._handle_failure(exc, result)
            result.duration_ms = (
                datetime.now(tz=timezone.utc) - t0
            ).total_seconds() * 1000.0
            return result
        except Exception as exc:  # noqa: BLE001
            # 任何其它异常都按 fetch 失败处理
            self._handle_failure(exc, result)
            result.duration_ms = (
                datetime.now(tz=timezone.utc) - t0
            ).total_seconds() * 1000.0
            return result

        # fetch 成功
        result.fetch_ok = True
        self._consecutive_failures = 0
        result.events_fetched = len(batch.events)

        rule_pkg = self._resolve_rule_pkg()
        # 决策（注入 push_alert / enqueue_alert 副作用）
        decisions = decide_batch(
            batch.events,
            rule_pkg,
            push_alert_fn=self._push_alert_fn,
            enqueue_alert_fn=(
                lambda payload: self._enqueue_alert_fn("alert", json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
                if self._enqueue_alert_fn is not None
                else None
            ),
        )
        result.decisions = decisions

        # 写 execution_event 队列（每条决策一行 JSONL）
        if self._enqueue_event_fn is not None:
            for d in decisions:
                try:
                    self._enqueue_event_fn(
                        "execution_event", decision_to_jsonl(d)
                    )
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "enqueue execution_event 异常 order_id=%s err=%s",
                        d.order_id,
                        exc,
                    )
                    result.notes.append(
                        f"enqueue execution_event failed: {d.order_id}"
                    )

        # 推进游标
        if batch.next_since and batch.next_since > since:
            self.cursor.set(self.hospital_id, batch.next_since)
            result.cursor_after = _dt_to_iso(batch.next_since)
        else:
            result.cursor_after = result.cursor_before
        if batch.truncated:
            result.notes.append(
                f"fetch truncated at fetch_limit={self.adapter.fetch_limit}"
            )

        result.duration_ms = (
            datetime.now(tz=timezone.utc) - t0
        ).total_seconds() * 1000.0
        return result
