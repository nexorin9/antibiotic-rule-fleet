"""antibiotic-rule-fleet · 拦截决策引擎（M4）。

设计要点：
- **输入**：`OrderEvent`（来自 Adapter fetch）+ 当前生效 `RulePackage`（来自 cache）；
- **输出**：`Decision{ status, severity, rule_id, reason, atc_tier, alert }`：
    * `status=pass`     资格码匹配 + 三级目录合规
    * `status=block`    越权（资格码缺失 / 等级与处方不匹配）
    * `status=escalate` 边界用例（特殊级未走感染科会诊 / chief 越级）
- **状态机**（优先级自上而下）：
    1) rule_pkg is None → advisory pass
    2) atc 不在 entries → block / high / atc_not_in_catalog
    3) entry.tier 非法（不在 ANTIBIOTIC_TIERS）→ block / high / invalid_tier_in_catalog
    4) tier=special AND 资格码 != infection_md → escalate / low / special_needs_infection_md
       （同时生成 MDT 会诊工单占位结构）
    5) tier=restricted AND 资格码 == resident → block / med / restricted_qual_too_low
    6) 资格码 not in allowed_quals → block / high / qual_not_allowed
    7) 其他 → pass / low
- **severity 评级**（与 M7 整改工单分级对齐）：
    * block + 资格码缺失（atc_not_in_catalog / qual_not_allowed / invalid_tier）→ high
    * block + 等级与处方不匹配（restricted_qual_too_low）→ med
    * escalate → low
- **MDT 工单**：escalate 路径自动生成 MDTConsultationTicket 占位结构
  （含工单号 / 责任科室 / 推荐动作 / 引用决策详情），调用方负责
  入库 / 推送 / 状态机；本模块只负责构造。
- **alert 通道**：push_alert(decision, push_alert_fn, enqueue_alert_fn) 统一
  通过 Adapter.push_alert（best-effort）+ 通过 offline_queue 写入告警事件
  （断网时堆积），不抛异常。
- **反拟真纪律**：atc 不在目录时给出明确 reason 但绝不暴露真实药名；
- **可注入**：rule_pkg 为 None → 全量 pass（仅调试用，逻辑不容许生产使用）；
- **单测友好**：函数式 API；side effect（push_alert / enqueue）走回调注入。
"""
from __future__ import annotations

import json
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from .adapters.base import (
    ANTIBIOTIC_TIERS,
    AlertPayload,
    OrderEvent,
    PRESCRIBER_QUAL_CODES,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量与数据类
# ---------------------------------------------------------------------------

# 状态枚举（与 M5 execution_chain / M7 rectification 对齐）
STATUS_PASS = "pass"
STATUS_BLOCK = "block"
STATUS_ESCALATE = "escalate"
ALL_STATUSES: tuple[str, ...] = (STATUS_PASS, STATUS_BLOCK, STATUS_ESCALATE)

# 严重度枚举
SEVERITY_LOW = "low"
SEVERITY_MED = "med"
SEVERITY_HIGH = "high"
ALL_SEVERITIES: tuple[str, ...] = (SEVERITY_LOW, SEVERITY_MED, SEVERITY_HIGH)

# MDT 会诊：推荐会诊时效（小时）
DEFAULT_MDT_RESPONSE_HOURS = 24

# Reason 字符串枚举（与 M7 rectification_ticket.reason 对齐）
REASON_NO_RULE_PKG = "no_rule_pkg_installed"
REASON_ATC_NOT_IN_CATALOG = "atc_not_in_catalog"
REASON_INVALID_TIER = "invalid_tier_in_catalog"
REASON_SPECIAL_NEEDS_MDT = "special_needs_infection_md"
REASON_RESTRICTED_QUAL_TOO_LOW = "restricted_qual_too_low"
REASON_QUAL_NOT_ALLOWED = "qual_not_allowed"
REASON_WITHIN_POLICY = "within_policy"


@dataclass(frozen=True)
class Decision:
    """单条医嘱拦截决策。"""

    order_id: str
    hospital_id: str
    atc_code: str
    prescriber_qual: str
    status: str  # pass / block / escalate
    severity: str  # low / med / high
    rule_id: Optional[str] = None  # 命中的 rule entry id（atc5 + tier）
    reason: str = ""
    atc_tier: Optional[str] = None  # non_restricted / restricted / special / None
    # 是否需要回写 HIS / 入队告警
    push_alert: bool = False
    enqueue_alert: bool = False
    # 评估时间（UTC ISO8601）
    evaluated_at: str = ""
    # 自由扩展字段
    extra: Dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> Dict[str, Any]:
        return {
            "order_id": self.order_id,
            "hospital_id": self.hospital_id,
            "atc_code": self.atc_code,
            "prescriber_qual": self.prescriber_qual,
            "status": self.status,
            "severity": self.severity,
            "rule_id": self.rule_id,
            "reason": self.reason,
            "atc_tier": self.atc_tier,
            "push_alert": self.push_alert,
            "enqueue_alert": self.enqueue_alert,
            "evaluated_at": self.evaluated_at,
            "extra": dict(self.extra),
        }


# 副作用回调签名（便于测试注入）
PushAlertFn = Callable[[str, AlertPayload], bool]
EnqueueAlertFn = Callable[[Dict[str, Any]], None]


# ---------------------------------------------------------------------------
# MDT 会诊工单（escalate 路径占位结构）
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class MDTConsultationTicket:
    """MDT (Multi-Disciplinary Team) 会诊工单占位结构。

    仅在 escalate 决策时生成；不直接入库 / 推送，调用方负责：
      1) 写入 M7 rectification 体系（createTicket(TicketSource=escalate, ...))
      2) 推送至感染科 / 医务科工作流
      3) 跟踪闭环 + SLA（默认 24h 内会诊 / 72h 闭环）
    """

    ticket_id: str
    hospital_id: str
    responsible_dept: str  # 默认 "感染科MDT室"
    atc_code: str
    atc_tier: str
    prescriber_qual: str
    order_id: str
    decision_reason: str
    recommended_action: str
    severity: str  # low / med / high
    response_due_hours: int  # 默认 24
    source_decision: Decision  # 引用原始决策便于审计
    created_at: str
    extra: Dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> Dict[str, Any]:
        return {
            "ticket_id": self.ticket_id,
            "hospital_id": self.hospital_id,
            "responsible_dept": self.responsible_dept,
            "atc_code": self.atc_code,
            "atc_tier": self.atc_tier,
            "prescriber_qual": self.prescriber_qual,
            "order_id": self.order_id,
            "decision_reason": self.decision_reason,
            "recommended_action": self.recommended_action,
            "severity": self.severity,
            "response_due_hours": self.response_due_hours,
            "source_decision": self.source_decision.as_dict(),
            "created_at": self.created_at,
            "extra": dict(self.extra),
        }


# ---------------------------------------------------------------------------
# Severity 评级与 MDT 工单生成辅助
# ---------------------------------------------------------------------------


def classify_severity(
    status: str,
    qual: str,
    atc_tier: Optional[str],
    reason: str,
) -> str:
    """决策 severity 评级（与 M7 整改 SLA 对齐）。

    规则：
      - block + atc_not_in_catalog → high
      - block + invalid_tier_in_catalog → high
      - block + qual_not_allowed → high
      - block + restricted_qual_too_low → med
      - escalate + special_needs_infection_md → low
      - pass → low
      - 其他兜底 → low
    """
    if status == STATUS_BLOCK:
        if reason in (REASON_ATC_NOT_IN_CATALOG, REASON_INVALID_TIER, REASON_QUAL_NOT_ALLOWED):
            return SEVERITY_HIGH
        if reason == REASON_RESTRICTED_QUAL_TOO_LOW:
            return SEVERITY_MED
        return SEVERITY_HIGH
    if status == STATUS_ESCALATE:
        return SEVERITY_LOW
    return SEVERITY_LOW


def _new_mdt_ticket_id() -> str:
    """生成 MDT 工单号（UUID v4 hex 片段）。"""
    return f"mdt-{uuid.uuid4().hex[:12]}"


def generate_mdt_ticket(
    decision: Decision,
    *,
    hospital_id: Optional[str] = None,
    responsible_dept: str = "感染科MDT室",
    response_due_hours: int = DEFAULT_MDT_RESPONSE_HOURS,
    recommended_action: Optional[str] = None,
    now: Optional[datetime] = None,
) -> MDTConsultationTicket:
    """为 escalate 决策生成 MDT 会诊工单占位结构。

    仅在 decision.status == STATUS_ESCALATE 时调用；其他状态调用抛 ValueError。
    调用方负责入库（createTicket） / 推送（infection_md_team webhook）。
    """
    if decision.status != STATUS_ESCALATE:
        raise ValueError(
            f"generate_mdt_ticket 仅接受 escalate 决策，实际: {decision.status}"
        )

    created_at = (now or datetime.now(tz=timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    return MDTConsultationTicket(
        ticket_id=_new_mdt_ticket_id(),
        hospital_id=hospital_id or decision.hospital_id or "<EXAMPLE_HOSPITAL_ID>",
        responsible_dept=responsible_dept,
        atc_code=decision.atc_code,
        atc_tier=decision.atc_tier or "special",
        prescriber_qual=decision.prescriber_qual,
        order_id=decision.order_id,
        decision_reason=decision.reason,
        recommended_action=recommended_action
        or (decision.extra or {}).get("recommended_action", "trigger_mdt_consultation"),
        severity=decision.severity,
        response_due_hours=response_due_hours,
        source_decision=decision,
        created_at=created_at,
        extra={
            "evaluated_at": decision.evaluated_at,
            "tier_label_zh": (decision.extra or {}).get("tier_label_zh", "特殊使用"),
            "note": "MDT 会诊工单占位结构；M7 整改链路负责入库 + 推送 + SLA 追踪",
        },
    )


# ---------------------------------------------------------------------------
# RulePackage 解析辅助
# ---------------------------------------------------------------------------


def _index_rule_entries(pkg: Mapping[str, Any]) -> Dict[str, Dict[str, Any]]:
    """将 RulePackage 的 entries 列表索引为 atc5 → entry 字典。"""
    idx: Dict[str, Dict[str, Any]] = {}
    for e in pkg.get("entries") or []:
        atc5 = (e.get("atc5") or "").strip().upper()
        if atc5:
            idx[atc5] = e
    return idx


def _normalize_qual(q: str) -> str:
    """资格码归一（与 adapters/base._normalize_qual 行为一致）。"""
    if not q:
        return ""
    s = str(q).strip().lower()
    return s if s in PRESCRIBER_QUAL_CODES else s


# ---------------------------------------------------------------------------
# 决策状态机
# ---------------------------------------------------------------------------


def _utcnow_iso() -> str:
    return datetime.now(tz=timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def decide(
    order: OrderEvent,
    rule_pkg: Optional[Mapping[str, Any]],
    *,
    now: Optional[datetime] = None,
) -> Decision:
    """对单条 OrderEvent 给出拦截决策。

    决策规则（与 rule-dsl.ts 一致）：
      1) rule_pkg 为 None → status=pass / severity=low（仅占位兜底，
         生产路径必须先安装规则包；install_ack 缺失会通过 watchdog 告警）；
      2) atc 不在 entries → status=block / severity=high（reason: atc_not_in_catalog）；
      3) 资格码不在 allowed_quals → status=block / severity=high（reason: qual_not_allowed）；
      4) tier == special 且资格码 != infection_md → status=escalate（reason: special_needs_infection_md）；
      5) tier == restricted 且资格码 ∈ {resident} → status=block（reason: restricted_qual_too_low）severity=med；
      6) 其他 → status=pass / severity=low。
    """
    rule_id: Optional[str] = None
    atc_tier: Optional[str] = None
    reason: str = ""
    status: str = STATUS_PASS
    severity: str = SEVERITY_LOW
    push_alert = False
    enqueue_alert = False
    extra: Dict[str, Any] = {}

    atc = (order.atc_code or "").strip().upper()
    qual = _normalize_qual(order.prescriber_qual)

    if rule_pkg is None:
        return Decision(
            order_id=order.order_id,
            hospital_id=order.hospital_id,
            atc_code=atc,
            prescriber_qual=qual,
            status=STATUS_PASS,
            severity=SEVERITY_LOW,
            rule_id=None,
            reason=REASON_NO_RULE_PKG,
            atc_tier=None,
            push_alert=False,
            enqueue_alert=False,
            evaluated_at=_utcnow_iso(),
            extra={"note": "no_rule_pkg; advisory pass only"},
        )

    entries = _index_rule_entries(rule_pkg)

    # 1) atc 不在目录
    if atc not in entries:
        return Decision(
            order_id=order.order_id,
            hospital_id=order.hospital_id,
            atc_code=atc,
            prescriber_qual=qual,
            status=STATUS_BLOCK,
            severity=SEVERITY_HIGH,
            rule_id=None,
            reason=REASON_ATC_NOT_IN_CATALOG,
            atc_tier=None,
            push_alert=True,
            enqueue_alert=True,
            evaluated_at=_utcnow_iso(),
            extra={"hint": "ATC5 不在中心下发的分级目录内"},
        )

    entry = entries[atc]
    atc_tier = (entry.get("tier") or "").strip().lower() or None
    if atc_tier not in ANTIBIOTIC_TIERS:
        # 异常：tier 字段不合法 → 视为目录错误
        return Decision(
            order_id=order.order_id,
            hospital_id=order.hospital_id,
            atc_code=atc,
            prescriber_qual=qual,
            status=STATUS_BLOCK,
            severity=SEVERITY_HIGH,
            rule_id=atc,
            reason=REASON_INVALID_TIER,
            atc_tier=atc_tier,
            push_alert=True,
            enqueue_alert=True,
            evaluated_at=_utcnow_iso(),
            extra={"raw_tier": atc_tier},
        )

    rule_id = atc
    allowed_quals = [
        _normalize_qual(q) for q in (entry.get("allowed_quals") or [])
    ]

    # 2) special 必须 infection_md 会诊（先于 qual_not_allowed；
    #    special 仅允许 infection_md → chief 走 escalate 路径而非 qual_not_allowed）
    if atc_tier == "special" and qual != "infection_md":
        return Decision(
            order_id=order.order_id,
            hospital_id=order.hospital_id,
            atc_code=atc,
            prescriber_qual=qual,
            status=STATUS_ESCALATE,
            severity=SEVERITY_LOW,
            rule_id=rule_id,
            reason=REASON_SPECIAL_NEEDS_MDT,
            atc_tier=atc_tier,
            push_alert=False,  # escalate 不立即告警，走 MDT 会诊工单
            enqueue_alert=True,
            evaluated_at=_utcnow_iso(),
            extra={
                "recommended_action": "trigger_mdt_consultation",
                "tier_label_zh": _tier_label_zh(atc_tier),
            },
        )

    # 3) restricted 不允许 resident（先于 qual_not_allowed；
    #    否则 resident 会被判定为 qual_not_allowed/high，丢失"等级偏低"语义）
    if atc_tier == "restricted" and qual == "resident":
        return Decision(
            order_id=order.order_id,
            hospital_id=order.hospital_id,
            atc_code=atc,
            prescriber_qual=qual,
            status=STATUS_BLOCK,
            severity=SEVERITY_MED,
            rule_id=rule_id,
            reason=REASON_RESTRICTED_QUAL_TOO_LOW,
            atc_tier=atc_tier,
            push_alert=True,
            enqueue_alert=True,
            evaluated_at=_utcnow_iso(),
            extra={
                "min_qual_required": "attending",
                "tier_label_zh": _tier_label_zh(atc_tier),
            },
        )

    # 4) 资格码不在 allowed_quals
    if qual not in allowed_quals:
        # severity 评级：资格码缺失（未提供 / 未识别）→ high；已知但不在内 → high
        return Decision(
            order_id=order.order_id,
            hospital_id=order.hospital_id,
            atc_code=atc,
            prescriber_qual=qual,
            status=STATUS_BLOCK,
            severity=SEVERITY_HIGH,
            rule_id=rule_id,
            reason=REASON_QUAL_NOT_ALLOWED,
            atc_tier=atc_tier,
            push_alert=True,
            enqueue_alert=True,
            evaluated_at=_utcnow_iso(),
            extra={
                "allowed_quals": allowed_quals,
                "tier_label_zh": _tier_label_zh(atc_tier),
            },
        )

    # 5) 默认 pass
    return Decision(
        order_id=order.order_id,
        hospital_id=order.hospital_id,
        atc_code=atc,
        prescriber_qual=qual,
        status=STATUS_PASS,
        severity=SEVERITY_LOW,
        rule_id=rule_id,
        reason=REASON_WITHIN_POLICY,
        atc_tier=atc_tier,
        push_alert=False,
        enqueue_alert=False,
        evaluated_at=_utcnow_iso(),
        extra={"tier_label_zh": _tier_label_zh(atc_tier)},
    )


def decide_batch(
    orders: List[OrderEvent],
    rule_pkg: Optional[Mapping[str, Any]],
    *,
    push_alert_fn: Optional[PushAlertFn] = None,
    enqueue_alert_fn: Optional[EnqueueAlertFn] = None,
) -> List[Decision]:
    """批量决策：对每条 OrderEvent 跑 decide，并按需触发副作用回调。

    side effect 走回调注入，便于测试 mock；调用方应在生产环境把
    push_alert_fn 绑定到 Adapter.push_alert，enqueue_alert_fn 绑定到
    offline_queue.enqueue(type=alert, ...)。
    """
    decisions: List[Decision] = []
    for order in orders:
        d = decide(order, rule_pkg)
        if d.push_alert and push_alert_fn is not None:
            try:
                push_alert_fn(d.order_id, _decision_to_alert(d))
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "push_alert 回调异常 order_id=%s err=%s", d.order_id, exc
                )
        if d.enqueue_alert and enqueue_alert_fn is not None:
            try:
                enqueue_alert_fn(_decision_to_queue_payload(d))
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "enqueue_alert 回调异常 order_id=%s err=%s", d.order_id, exc
                )
        decisions.append(d)
    return decisions


# ---------------------------------------------------------------------------
# push_alert 副作用统一入口（与 M7 rectification ticket 联动）
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AlertResult:
    """push_alert 单次副作用结果。"""

    decision: Decision
    pushed_to_his: bool  # push_alert_fn 返回值（True=送达）
    enqueued: bool  # enqueue_alert_fn 是否被调用成功
    mdt_ticket: Optional[MDTConsultationTicket] = None  # escalate 时自动生成
    error: Optional[str] = None  # 副作用异常时记录

    def as_dict(self) -> Dict[str, Any]:
        return {
            "decision": self.decision.as_dict(),
            "pushed_to_his": self.pushed_to_his,
            "enqueued": self.enqueued,
            "mdt_ticket": self.mdt_ticket.as_dict() if self.mdt_ticket else None,
            "error": self.error,
        }


def push_alert(
    decision: Decision,
    *,
    push_alert_fn: Optional[PushAlertFn] = None,
    enqueue_alert_fn: Optional[EnqueueAlertFn] = None,
    mdt_ticket_factory: Optional[Callable[[Decision], MDTConsultationTicket]] = None,
) -> AlertResult:
    """统一告警副作用入口：Adapter.push_alert + offline_queue.enqueue + MDT 工单。

    - decision.push_alert = True → 调用 push_alert_fn(order_id, AlertPayload)
    - decision.enqueue_alert = True → 调用 enqueue_alert_fn(payload)
    - decision.status = STATUS_ESCALATE → 自动调用 mdt_ticket_factory 生成
      MDT 会诊工单占位结构（默认使用 generate_mdt_ticket）
    - 任何 callback 抛异常 → 记录 error 字段但不抛（best-effort）

    Returns:
        AlertResult 含本次副作用执行结果（成功 / 失败 + MDT 工单引用）
    """
    pushed: bool = False
    enqueued: bool = False
    mdt_ticket: Optional[MDTConsultationTicket] = None
    error: Optional[str] = None

    # 1) HIS 回写（block 触发）
    if decision.push_alert and push_alert_fn is not None:
        try:
            pushed = bool(push_alert_fn(decision.order_id, _decision_to_alert(decision)))
        except Exception as exc:  # noqa: BLE001
            error = f"push_alert failed: {exc}"
            logger.warning("push_alert 异常 order_id=%s err=%s", decision.order_id, exc)

    # 2) 离线队列入队（block / escalate 触发）
    if decision.enqueue_alert and enqueue_alert_fn is not None:
        try:
            enqueue_alert_fn(_decision_to_queue_payload(decision))
            enqueued = True
        except Exception as exc:  # noqa: BLE001
            error = (error + "; " if error else "") + f"enqueue_alert failed: {exc}"
            logger.warning("enqueue_alert 异常 order_id=%s err=%s", decision.order_id, exc)

    # 3) MDT 会诊工单（仅 escalate 触发）
    if decision.status == STATUS_ESCALATE:
        try:
            factory = mdt_ticket_factory or generate_mdt_ticket
            mdt_ticket = factory(decision)
        except Exception as exc:  # noqa: BLE001
            error = (error + "; " if error else "") + f"mdt_ticket failed: {exc}"
            logger.warning("MDT 工单生成异常 order_id=%s err=%s", decision.order_id, exc)

    return AlertResult(
        decision=decision,
        pushed_to_his=pushed,
        enqueued=enqueued,
        mdt_ticket=mdt_ticket,
        error=error,
    )


def decide_with_mdt(
    order: OrderEvent,
    rule_pkg: Optional[Mapping[str, Any]],
    *,
    push_alert_fn: Optional[PushAlertFn] = None,
    enqueue_alert_fn: Optional[EnqueueAlertFn] = None,
) -> Tuple[Decision, Optional[MDTConsultationTicket]]:
    """decide + push_alert 便捷封装：返回 (Decision, MDT 工单 or None)。

    - 与 decide_batch 的区别：单独处理单条 order；返回 MDT 工单便于调用方入库
    - 不抛异常；副作用失败时 decision 仍正常返回，调用方可通过 AlertResult.error
      字段诊断（见 push_alert 函数返回）
    """
    d = decide(order, rule_pkg)
    if d.push_alert or d.enqueue_alert or d.status == STATUS_ESCALATE:
        result = push_alert(
            d,
            push_alert_fn=push_alert_fn,
            enqueue_alert_fn=enqueue_alert_fn,
        )
        return d, result.mdt_ticket
    return d, None


# ---------------------------------------------------------------------------
# 辅助转换
# ---------------------------------------------------------------------------


def _decision_to_alert(d: Decision) -> AlertPayload:
    """Decision → Adapter.push_alert 输入。"""
    return AlertPayload(
        order_id=d.order_id,
        decision=d.status,  # type: ignore[arg-type]
        severity=d.severity,  # type: ignore[arg-type]
        rule_id=d.rule_id,
        reason=d.reason,
        actor="interceptor",
        extra=dict(d.extra),
    )


def _decision_to_queue_payload(d: Decision) -> Dict[str, Any]:
    """Decision → offline_queue.enqueue 的 payload（JSON 序列化）。"""
    return {
        "order_id": d.order_id,
        "hospital_id": d.hospital_id,
        "atc_code": d.atc_code,
        "prescriber_qual": d.prescriber_qual,
        "status": d.status,
        "severity": d.severity,
        "rule_id": d.rule_id,
        "reason": d.reason,
        "atc_tier": d.atc_tier,
        "evaluated_at": d.evaluated_at,
        "alert_type": d.status,  # 告警类型（pass/block/escalate）
        "recommended_action": (d.extra or {}).get("recommended_action", ""),
        "extra": dict(d.extra),
    }


def decision_to_jsonl(d: Decision) -> str:
    """Decision → JSONL 单行（供 execution_chain 等链路使用）。"""
    return json.dumps(d.as_dict(), ensure_ascii=False, separators=(",", ":"))


def _tier_label_zh(tier: Optional[str]) -> str:
    return {
        "non_restricted": "非限制使用",
        "restricted": "限制使用",
        "special": "特殊使用",
    }.get(tier or "", "未分级")


# ---------------------------------------------------------------------------
# 统计辅助（供 dashboard / SLA 计算复用）
# ---------------------------------------------------------------------------


def summarize(decisions: List[Decision]) -> Dict[str, int]:
    """对一组决策做状态分布统计。"""
    out: Dict[str, int] = {s: 0 for s in ALL_STATUSES}
    for d in decisions:
        out[d.status] = out.get(d.status, 0) + 1
    out["_total"] = len(decisions)
    return out


def severity_count(decisions: List[Decision]) -> Dict[str, int]:
    """对一组决策做严重度分布统计。"""
    out: Dict[str, int] = {s: 0 for s in ALL_SEVERITIES}
    for d in decisions:
        out[d.severity] = out.get(d.severity, 0) + 1
    out["_total"] = len(decisions)
    return out
