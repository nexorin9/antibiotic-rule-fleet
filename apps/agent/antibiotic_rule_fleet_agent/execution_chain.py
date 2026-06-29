"""antibiotic-rule-fleet · 边缘 agent 端执行链本地日志（M5 · Task #29）。

设计要点：
- **持久化**：每家成员医院一个 SQLite 文件（默认路径：
  ``<data_root>/exec_chain/<hospital_id>.sqlite``），表 ``execution_event``；
- **与中心契约**：本表字段顺序与中心
  ``apps/center/src/infra/migrations/004_execution_chain.sql`` 完全兼容；
- **SM3 流式哈希**：每条事件追加时基于「同一 hospital 内上一条
  curr_hash」计算本条 curr_hash；首条 prev_hash = 64 个 '0'；
- **乱序归并**：agent 在断网期间会按事件实际发生时间乱序追加；
  网络恢复后由中心 ``flushExecutionEvents`` 按 decision_ts 升序归并；
  agent 本表无 seq 强制（仅供本地追溯），不维护中心侧的 seq 概念；
- **去重**：本地唯一约束 ``(order_pseudo_id, decision_ts)`` 防止重复
  写入；与中心 ``uq_execution_event_dedup`` 配合实现端到端去重；
- **审计 hash 占位**：每条记录写入 ``audit_hash =
  SM3(prev_hash|order_pseudo_id|decision_ts)``（与 offline_queue 风格
  一致），便于本地排查时不依赖 SM3 流式链也可粗筛。

反拟真纪律：
- 所有 hospital_id / agent_id / order_pseudo_id 使用 ``<EXAMPLE_*>`` /
  ``<PSEUDO_ID>`` 占位；真实部署中均经 SM3 脱敏。
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------


# 决策枚举（与中心端 execution-chain.ts DECISION_VALUES 严格对齐）
DECISION_PASS = "pass"
DECISION_BLOCK = "block"
DECISION_ESCALATE = "escalate"
DECISION_VALUES: Tuple[str, ...] = (DECISION_PASS, DECISION_BLOCK, DECISION_ESCALATE)

# 严重程度
SEVERITY_LOW = "low"
SEVERITY_MED = "med"
SEVERITY_HIGH = "high"
SEVERITY_VALUES: Tuple[str, ...] = (SEVERITY_LOW, SEVERITY_MED, SEVERITY_HIGH)

# SM3 genesis（64 个 '0'）
GENESIS_HASH = "0" * 64

# 状态
STATUS_PENDING = "pending"
STATUS_FLUSHED = "flushed"
STATUS_DEAD = "dead"
ALL_STATUSES: Tuple[str, ...] = (STATUS_PENDING, STATUS_FLUSHED, STATUS_DEAD)


class ExecutionChainError(Exception):
    """执行链读写错误。"""


class InvalidExecutionPayloadError(ExecutionChainError):
    """payload 字段不合法。"""

    def __init__(self, reason: str) -> None:
        super().__init__(f"invalid execution event: {reason}")
        self.reason = reason


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _sm3_hex_local(input_str: str) -> str:
    """本地 SM3 hex（与 cache.py 同样的实现，避免循环依赖）。"""
    try:
        from gmssl import sm3, func  # type: ignore

        return sm3.sm3_hash(func.bytes_to_list(input_str.encode("utf-8")))
    except Exception:  # pragma: no cover - 离线环境回退
        import hashlib

        return hashlib.sha256(input_str.encode("utf-8")).hexdigest()


def _canonicalize(payload: Mapping[str, Any]) -> str:
    """与中心端 canonicalizeExecutionPayload 语义一致：key 排序、剔除 undefined。"""
    obj: Dict[str, Any] = {}
    for k in sorted(payload.keys()):
        v = payload[k]
        if v is None or v is _UNSET:
            continue
        obj[k] = v
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


class _UnsetType:
    """占位 sentinel：用于 _canonicalize 中区分 'field absent' vs 'field = None'。"""


_UNSET = _UnsetType()


# ---------------------------------------------------------------------------
# 数据类
# ---------------------------------------------------------------------------


@dataclass
class LocalExecutionEvent:
    """本地执行链单条事件。"""

    seq: int
    hospital_id: str
    agent_id: str
    order_pseudo_id: str
    decision: str
    severity: str
    atc5: str
    prescriber_qual: str
    decision_ts: str
    rule_id: Optional[str]
    reason: Optional[str]
    metadata: Dict[str, Any]
    prev_hash: str
    curr_hash: str
    audit_hash: str
    status: str
    created_at: str
    received_at: Optional[str] = None  # 中心确认 flush 成功后回写

    def as_dict(self) -> dict:
        return {
            "seq": self.seq,
            "hospital_id": self.hospital_id,
            "agent_id": self.agent_id,
            "order_pseudo_id": self.order_pseudo_id,
            "decision": self.decision,
            "severity": self.severity,
            "atc5": self.atc5,
            "prescriber_qual": self.prescriber_qual,
            "decision_ts": self.decision_ts,
            "rule_id": self.rule_id,
            "reason": self.reason,
            "metadata": dict(self.metadata),
            "prev_hash": self.prev_hash,
            "curr_hash": self.curr_hash,
            "audit_hash": self.audit_hash,
            "status": self.status,
            "created_at": self.created_at,
            "received_at": self.received_at,
        }


@dataclass
class FlushBatchResult:
    """flush 一批事件到中心的结果。"""

    attempted: int
    succeeded: int
    failed: int
    duration_ms: float = 0.0
    last_error: Optional[str] = None

    def as_dict(self) -> dict:
        return {
            "attempted": self.attempted,
            "succeeded": self.succeeded,
            "failed": self.failed,
            "duration_ms": round(self.duration_ms, 2),
            "last_error": self.last_error,
        }


# ---------------------------------------------------------------------------
# ExecutionChainLocal
# ---------------------------------------------------------------------------


class ExecutionChainLocal:
    """边缘 agent 端执行链本地日志。

    每家成员医院一个 SQLite 文件（默认 ``./data/exec_chain/<hospital_id>.sqlite``）。
    线程安全：所有写操作经由 ``_lock`` 串行化。

    使用模式：
      >>> ec = ExecutionChainLocal(hospital_id="<EXAMPLE_HOSP_1>",
      ...                          agent_id="<AGENT_001>")
      >>> ev = ec.append(order_pseudo_id="<PSEUDO_ORDER_1>",
      ...                decision="block", severity="high",
      ...                atc5="J01AA", prescriber_qual="resident",
      ...                decision_ts="2026-06-30T00:00:00Z",
      ...                reason="missing senior signature")
      >>> # 断网恢复后批量 flush
      >>> events = ec.list_pending(limit=100)
      >>> result = ec.flush(events, send_fn=...)
    """

    def __init__(
        self,
        hospital_id: str,
        agent_id: str,
        *,
        db_path: Optional[Path] = None,
        data_root: Optional[Path] = None,
    ) -> None:
        if not hospital_id or not isinstance(hospital_id, str):
            raise InvalidExecutionPayloadError("hospital_id is required")
        if not agent_id or not isinstance(agent_id, str):
            raise InvalidExecutionPayloadError("agent_id is required")
        self.hospital_id = hospital_id
        self.agent_id = agent_id
        if db_path is None:
            root = Path(data_root) if data_root else Path("./data")
            db_path = (root / "exec_chain" / f"{hospital_id}.sqlite").resolve()
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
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
                conn.execute("PRAGMA foreign_keys=ON")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS execution_event (
                        seq INTEGER PRIMARY KEY AUTOINCREMENT,
                        hospital_id TEXT NOT NULL,
                        agent_id TEXT NOT NULL,
                        order_pseudo_id TEXT NOT NULL,
                        decision TEXT NOT NULL,
                        severity TEXT NOT NULL,
                        atc5 TEXT NOT NULL,
                        prescriber_qual TEXT NOT NULL,
                        decision_ts TEXT NOT NULL,
                        rule_id TEXT,
                        reason TEXT,
                        metadata TEXT NOT NULL DEFAULT '{}',
                        prev_hash TEXT NOT NULL,
                        curr_hash TEXT NOT NULL,
                        audit_hash TEXT NOT NULL,
                        status TEXT NOT NULL DEFAULT 'pending',
                        created_at TEXT NOT NULL,
                        received_at TEXT
                    )
                    """
                )
                # 去重：同一 hospital 内 (order_pseudo_id, decision_ts) 唯一
                conn.execute(
                    """
                    CREATE UNIQUE INDEX IF NOT EXISTS uq_execution_event_dedup
                    ON execution_event (hospital_id, order_pseudo_id, decision_ts)
                    """
                )
                # 辅助索引：按 status + decision_ts 拉取待 flush
                conn.execute(
                    """
                    CREATE INDEX IF NOT EXISTS idx_execution_event_status_ts
                    ON execution_event (status, decision_ts)
                    """
                )
                # 辅助索引：按 atc5 过滤（DDD 统计 / 飞检）
                conn.execute(
                    """
                    CREATE INDEX IF NOT EXISTS idx_execution_event_atc5
                    ON execution_event (atc5)
                    """
                )
            finally:
                conn.close()

    # ---- 字段校验 ----
    @staticmethod
    def _validate_payload(
        *,
        order_pseudo_id: str,
        decision: str,
        severity: str,
        atc5: str,
        prescriber_qual: str,
        decision_ts: str,
    ) -> None:
        if not order_pseudo_id:
            raise InvalidExecutionPayloadError("order_pseudo_id is required")
        if decision not in DECISION_VALUES:
            raise InvalidExecutionPayloadError(
                f"invalid decision: {decision} (expected one of {DECISION_VALUES})"
            )
        if severity not in SEVERITY_VALUES:
            raise InvalidExecutionPayloadError(
                f"invalid severity: {severity} (expected one of {SEVERITY_VALUES})"
            )
        if not atc5 or not isinstance(atc5, str):
            raise InvalidExecutionPayloadError("atc5 is required")
        # ATC5：1 个字母 + 2 个数字 + 2 个字母
        import re as _re

        if not _re.match(r"^[A-Z][0-9]{2}[A-Z]{2}$", atc5):
            raise InvalidExecutionPayloadError(
                f"invalid atc5: {atc5} (expected ATC5 format like J01AA)"
            )
        if not prescriber_qual:
            raise InvalidExecutionPayloadError("prescriber_qual is required")
        if not decision_ts:
            raise InvalidExecutionPayloadError("decision_ts is required")

    # ---- 追加 ----
    def append(
        self,
        *,
        order_pseudo_id: str,
        decision: str,
        severity: str,
        atc5: str,
        prescriber_qual: str,
        decision_ts: str,
        rule_id: Optional[str] = None,
        reason: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> LocalExecutionEvent:
        """追加一条执行事件（同步写本地 SQLite + 计算 SM3 流式 hash）。"""
        self._validate_payload(
            order_pseudo_id=order_pseudo_id,
            decision=decision,
            severity=severity,
            atc5=atc5,
            prescriber_qual=prescriber_qual,
            decision_ts=decision_ts,
        )
        meta = dict(metadata) if metadata else {}
        meta.setdefault("agent_id_local", self.agent_id)

        with self._lock:
            conn = self._conn()
            try:
                # 1) 取 prev_hash（hospital 内最后一条 curr_hash）
                row = conn.execute(
                    """
                    SELECT curr_hash FROM execution_event
                    WHERE hospital_id = ?
                    ORDER BY seq DESC LIMIT 1
                    """,
                    (self.hospital_id,),
                ).fetchone()
                prev_hash = row["curr_hash"] if row else GENESIS_HASH

                # 2) canonical 序列化（与中心严格一致）
                payload_for_hash: Dict[str, Any] = {
                    "agent_id": self.agent_id,
                    "atc5": atc5,
                    "decision": decision,
                    "decision_ts": decision_ts,
                    "hospital_id": self.hospital_id,
                    "order_pseudo_id": order_pseudo_id,
                    "prescriber_qual": prescriber_qual,
                    "reason": reason,
                    "rule_id": rule_id,
                    "severity": severity,
                    "metadata": meta,
                }
                canonical = _canonicalize(payload_for_hash)
                curr_hash = _sm3_hex_local(prev_hash + canonical)
                audit_hash = _sm3_hex_local(
                    f"{prev_hash}|{order_pseudo_id}|{decision_ts}"
                )

                # 3) 写入（status 默认 pending）
                cur = conn.execute(
                    """
                    INSERT INTO execution_event (
                        hospital_id, agent_id, order_pseudo_id, decision, severity,
                        atc5, prescriber_qual, decision_ts, rule_id, reason,
                        metadata, prev_hash, curr_hash, audit_hash,
                        status, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        self.hospital_id,
                        self.agent_id,
                        order_pseudo_id,
                        decision,
                        severity,
                        atc5,
                        prescriber_qual,
                        decision_ts,
                        rule_id,
                        reason,
                        json.dumps(meta, ensure_ascii=False, sort_keys=True),
                        prev_hash,
                        curr_hash,
                        audit_hash,
                        STATUS_PENDING,
                        _utcnow_iso(),
                    ),
                )
                seq = cur.lastrowid or 0
            except sqlite3.IntegrityError as e:
                # 去重冲突：抛特定异常便于调用方决定是静默 skip 还是上抛
                raise ExecutionChainError(
                    f"duplicate execution event: {order_pseudo_id} @ {decision_ts} ({e})"
                ) from e
            finally:
                conn.close()

        return LocalExecutionEvent(
            seq=seq,
            hospital_id=self.hospital_id,
            agent_id=self.agent_id,
            order_pseudo_id=order_pseudo_id,
            decision=decision,
            severity=severity,
            atc5=atc5,
            prescriber_qual=prescriber_qual,
            decision_ts=decision_ts,
            rule_id=rule_id,
            reason=reason,
            metadata=meta,
            prev_hash=prev_hash,
            curr_hash=curr_hash,
            audit_hash=audit_hash,
            status=STATUS_PENDING,
            created_at=_utcnow_iso(),
        )

    # ---- 查询 ----
    def get(self, seq: int) -> Optional[LocalExecutionEvent]:
        with self._lock:
            conn = self._conn()
            try:
                row = conn.execute(
                    "SELECT * FROM execution_event WHERE seq = ?", (seq,)
                ).fetchone()
            finally:
                conn.close()
        return self._row_to_event(row) if row else None

    def list_pending(self, limit: int = 100) -> List[LocalExecutionEvent]:
        """按 decision_ts 升序拉取待 flush 事件。"""
        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute(
                    """
                    SELECT * FROM execution_event
                    WHERE hospital_id = ? AND status = ?
                    ORDER BY decision_ts ASC, seq ASC
                    LIMIT ?
                    """,
                    (self.hospital_id, STATUS_PENDING, int(limit)),
                ).fetchall()
            finally:
                conn.close()
        return [self._row_to_event(r) for r in rows if r is not None]

    def list_all(self, limit: int = 1000) -> List[LocalExecutionEvent]:
        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute(
                    """
                    SELECT * FROM execution_event
                    WHERE hospital_id = ?
                    ORDER BY decision_ts ASC, seq ASC
                    LIMIT ?
                    """,
                    (self.hospital_id, int(limit)),
                ).fetchall()
            finally:
                conn.close()
        return [self._row_to_event(r) for r in rows if r is not None]

    def size(self, *, status: Optional[str] = None) -> int:
        with self._lock:
            conn = self._conn()
            try:
                if status is None:
                    row = conn.execute(
                        "SELECT COUNT(*) AS c FROM execution_event WHERE hospital_id = ?",
                        (self.hospital_id,),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT COUNT(*) AS c FROM execution_event WHERE hospital_id = ? AND status = ?",
                        (self.hospital_id, status),
                    ).fetchone()
            finally:
                conn.close()
        return int(row["c"]) if row else 0

    def chain_root(self) -> str:
        """本地链根（最后一条 curr_hash；空 = GENESIS_HASH）。"""
        with self._lock:
            conn = self._conn()
            try:
                row = conn.execute(
                    """
                    SELECT curr_hash FROM execution_event
                    WHERE hospital_id = ?
                    ORDER BY seq DESC LIMIT 1
                    """,
                    (self.hospital_id,),
                ).fetchone()
            finally:
                conn.close()
        return row["curr_hash"] if row else GENESIS_HASH

    def verify(self) -> Tuple[bool, Optional[int], Optional[str]]:
        """本地链完整性校验：逐条重算 prev_hash + curr_hash。"""
        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute(
                    """
                    SELECT seq, prev_hash, curr_hash, agent_id, atc5, decision,
                           decision_ts, hospital_id, order_pseudo_id, prescriber_qual,
                           reason, rule_id, severity, metadata
                    FROM execution_event
                    WHERE hospital_id = ?
                    ORDER BY seq ASC
                    """,
                    (self.hospital_id,),
                ).fetchall()
            finally:
                conn.close()

        prev = GENESIS_HASH
        for row in rows:
            if row["prev_hash"] != prev:
                return False, row["seq"], "prev_hash_mismatch"
            try:
                meta = json.loads(row["metadata"]) if row["metadata"] else {}
            except json.JSONDecodeError:
                meta = {}
            payload: Dict[str, Any] = {
                "agent_id": row["agent_id"],
                "atc5": row["atc5"],
                "decision": row["decision"],
                "decision_ts": row["decision_ts"],
                "hospital_id": row["hospital_id"],
                "order_pseudo_id": row["order_pseudo_id"],
                "prescriber_qual": row["prescriber_qual"],
                "reason": row["reason"],
                "rule_id": row["rule_id"],
                "severity": row["severity"],
                "metadata": meta,
            }
            canonical = _canonicalize(payload)
            expected = _sm3_hex_local(prev + canonical)
            if expected != row["curr_hash"]:
                return False, row["seq"], "curr_hash_mismatch"
            prev = row["curr_hash"]
        return True, None, None

    # ---- flush ----
    def flush(
        self,
        events: Sequence[LocalExecutionEvent],
        send_fn: "Any",
    ) -> FlushBatchResult:
        """批量 flush 一批事件到中心。

        :param events: 待 flush 事件列表（一般来自 ``list_pending``）
        :param send_fn: ``send_fn(event) -> bool``，返回 True 表示中心确认收妥
        :return: FlushBatchResult（attempted / succeeded / failed / duration_ms）
        """
        import time as _time

        if not events:
            return FlushBatchResult(attempted=0, succeeded=0, failed=0)

        started = _time.monotonic()
        succeeded = 0
        failed = 0
        last_error: Optional[str] = None
        confirmed_seq: List[int] = []

        for ev in events:
            try:
                ok = bool(send_fn(ev))
            except Exception as e:  # noqa: BLE001 - send_fn 由调用方实现
                ok = False
                last_error = repr(e)
            if ok:
                succeeded += 1
                confirmed_seq.append(ev.seq)
            else:
                failed += 1
                if last_error is None:
                    last_error = "send_fn returned False"

        # 批量更新 status：成功的 → flushed；失败的 → 保持 pending
        if confirmed_seq:
            placeholders = ",".join("?" * len(confirmed_seq))
            with self._lock:
                conn = self._conn()
                try:
                    conn.execute(
                        f"""
                        UPDATE execution_event
                        SET status = ?, received_at = ?
                        WHERE seq IN ({placeholders}) AND hospital_id = ?
                        """,
                        (STATUS_FLUSHED, _utcnow_iso(), *confirmed_seq, self.hospital_id),
                    )
                finally:
                    conn.close()

        duration_ms = (_time.monotonic() - started) * 1000.0
        return FlushBatchResult(
            attempted=len(events),
            succeeded=succeeded,
            failed=failed,
            duration_ms=duration_ms,
            last_error=last_error,
        )

    # ---- 内部 ----
    @staticmethod
    def _row_to_event(row: sqlite3.Row) -> LocalExecutionEvent:
        try:
            meta = json.loads(row["metadata"]) if row["metadata"] else {}
        except json.JSONDecodeError:
            meta = {}
        return LocalExecutionEvent(
            seq=int(row["seq"]),
            hospital_id=row["hospital_id"],
            agent_id=row["agent_id"],
            order_pseudo_id=row["order_pseudo_id"],
            decision=row["decision"],
            severity=row["severity"],
            atc5=row["atc5"],
            prescriber_qual=row["prescriber_qual"],
            decision_ts=row["decision_ts"],
            rule_id=row["rule_id"],
            reason=row["reason"],
            metadata=meta,
            prev_hash=row["prev_hash"],
            curr_hash=row["curr_hash"],
            audit_hash=row["audit_hash"],
            status=row["status"],
            created_at=row["created_at"],
            received_at=row["received_at"],
        )

    # ---- 调试 / 集成 ----
    def mark_dead(self, seq: int, reason: str) -> None:
        """手动将某条事件标记为 dead（flush 多次仍失败时由 watchdog 调用）。"""
        with self._lock:
            conn = self._conn()
            try:
                conn.execute(
                    """
                    UPDATE execution_event
                    SET status = ?
                    WHERE seq = ? AND hospital_id = ?
                    """,
                    (STATUS_DEAD, int(seq), self.hospital_id),
                )
                logger.warning(
                    "execution_event seq=%s marked dead: %s", seq, reason
                )
            finally:
                conn.close()

    def reset(self) -> None:
        """清空本地表（仅供测试 / 灾备时使用）。"""
        with self._lock:
            conn = self._conn()
            try:
                conn.execute("DELETE FROM execution_event WHERE hospital_id = ?", (self.hospital_id,))
            finally:
                conn.close()


# ---------------------------------------------------------------------------
# 工厂：按 agent_id 列表构建本地执行链
# ---------------------------------------------------------------------------


def build_local_execution_chains(
    hospital_id: str,
    agent_ids: Iterable[str],
    *,
    data_root: Optional[Path] = None,
) -> Dict[str, ExecutionChainLocal]:
    """批量创建本地执行链（多 agent 并行场景）。"""
    return {
        agent_id: ExecutionChainLocal(
            hospital_id=hospital_id,
            agent_id=agent_id,
            data_root=data_root,
        )
        for agent_id in agent_ids
    }
