"""antibiotic-rule-fleet · M4 拦截决策引擎深度测试（Task #25）。

覆盖范围（远超 ≥6 条款要求）：
  A. 完整三态状态机（pass / block / escalate）
     - pass: 3 路径（非限制/限制/特殊级 + 适配资格）
     - block: 4 路径（atc 不在目录 / 资格码不在 / restricted+resident / 非法 tier）
     - escalate: 2 路径（special+chief / special+resident）
  B. severity 评级（classify_severity 工具）
     - block + atc_not_in_catalog → high
     - block + invalid_tier → high
     - block + qual_not_allowed → high
     - block + restricted_qual_too_low → med
     - escalate → low
     - pass → low
  C. MDT 会诊工单生成（generate_mdt_ticket）
     - 仅 escalate 接受（其他状态抛 ValueError）
     - 默认值 + 自定义参数
     - 工单号 mdt-<uuid12> 格式
     - 工单字段完整性（hospital_id / responsible_dept / atc_code / ...）
  D. push_alert 副作用统一入口
     - block 触发 push_alert + enqueue_alert
     - escalate 触发 enqueue_alert + MDT 工单
     - pass 不触发副作用
     - 副作用异常 → AlertResult.error 记录 + 不抛
     - 副作用返回值正确（pushed / enqueued / mdt_ticket）
  E. decide_with_mdt 便捷封装
     - 返回 (Decision, MDT 工单 or None)
     - escalate → 含工单
     - pass / block → 工单为 None
  F. REASON_* 常量与 Decision 字段对齐
  G. 反拟真纪律
"""
from __future__ import annotations

import re
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import MagicMock

import pytest

from antibiotic_rule_fleet_agent.adapters.base import (
    AlertPayload,
    OrderEvent,
    PRESCRIBER_QUAL_CODES,
)
from antibiotic_rule_fleet_agent.interceptor import (
    DEFAULT_MDT_RESPONSE_HOURS,
    AlertResult,
    Decision,
    MDTConsultationTicket,
    REASON_ATC_NOT_IN_CATALOG,
    REASON_INVALID_TIER,
    REASON_NO_RULE_PKG,
    REASON_QUAL_NOT_ALLOWED,
    REASON_RESTRICTED_QUAL_TOO_LOW,
    REASON_SPECIAL_NEEDS_MDT,
    REASON_WITHIN_POLICY,
    SEVERITY_HIGH,
    SEVERITY_LOW,
    SEVERITY_MED,
    STATUS_BLOCK,
    STATUS_ESCALATE,
    STATUS_PASS,
    classify_severity,
    decide,
    decide_with_mdt,
    generate_mdt_ticket,
    push_alert,
)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def make_order():
    """工厂：构造 OrderEvent。所有 ID 均为占位符。"""

    def _make(
        atc_code: str = "J01CA00",
        prescriber_qual: str = "attending",
        order_id: str = "<EXAMPLE_ORDER_001>",
        hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
        order_ts: Optional[datetime] = None,
    ) -> OrderEvent:
        return OrderEvent(
            order_id=order_id,
            patient_pseudo_id="<EXAMPLE_PATIENT_001>",
            atc_code=atc_code,
            prescriber_qual=prescriber_qual,
            order_ts=order_ts or datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc),
            hospital_id=hospital_id,
            source_adapter="mock_his",
        )

    return _make


@pytest.fixture
def rule_pkg() -> Dict[str, Any]:
    """完整规则包：覆盖三档 tier + 多种资格码组合。"""
    return {
        "rule_package_id": "rp-test-detailed",
        "version": "2026.27",
        "ddd_table_version": "v2025.18",
        "effective_at": "2026-07-01T00:00:00Z",
        "source_template_ref": "seed/rule_templates.json",
        "prev_version_ref": None,
        "rollback_of": None,
        "entries": [
            {
                "atc5": "J01CA00",
                "generic_name": "<PLACEHOLDER_NON_RESTRICTED>",
                "tier": "non_restricted",
                "allowed_quals": list(PRESCRIBER_QUAL_CODES),
                "notes": "",
            },
            {
                "atc5": "J01DB01",
                "generic_name": "<PLACEHOLDER_RESTRICTED>",
                "tier": "restricted",
                "allowed_quals": [
                    "attending",
                    "associate_chief",
                    "chief",
                    "infection_md",
                ],
                "notes": "",
            },
            {
                "atc5": "J01XA01",
                "generic_name": "<PLACEHOLDER_SPECIAL>",
                "tier": "special",
                "allowed_quals": ["infection_md"],
                "notes": "国卫办医发〔2017〕10 号特殊级占位",
            },
        ],
    }


# ---------------------------------------------------------------------------
# A · 三态状态机完整覆盖
# ---------------------------------------------------------------------------


class TestStateMachineThreeStates:
    """完整三态：pass / block / escalate 状态机各路径。"""

    def test_pass_non_restricted_resident(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01CA00", prescriber_qual="resident"), rule_pkg)
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.atc_tier == "non_restricted"
        assert d.reason == REASON_WITHIN_POLICY
        assert d.push_alert is False
        assert d.enqueue_alert is False

    def test_pass_restricted_attending(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01DB01", prescriber_qual="attending"), rule_pkg)
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.atc_tier == "restricted"
        assert d.reason == REASON_WITHIN_POLICY

    def test_pass_special_infection_md(self, make_order, rule_pkg):
        d = decide(
            make_order(atc_code="J01XA01", prescriber_qual="infection_md"), rule_pkg
        )
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.atc_tier == "special"
        assert d.reason == REASON_WITHIN_POLICY

    def test_block_atc_not_in_catalog(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="Z99ZZ99", prescriber_qual="attending"), rule_pkg)
        assert d.status == STATUS_BLOCK
        assert d.severity == SEVERITY_HIGH
        assert d.reason == REASON_ATC_NOT_IN_CATALOG
        assert d.atc_tier is None
        assert d.push_alert is True
        assert d.enqueue_alert is True
        assert "hint" in d.extra

    def test_block_qual_not_allowed(self, make_order, rule_pkg):
        """非限制级允许所有资格码；用 restricted 验证资格码拦截。"""
        d = decide(
            make_order(atc_code="J01DB01", prescriber_qual="associate_chief"),
            rule_pkg,
        )
        # associate_chief 实际在 J01DB01 allowed_quals 内 → 应为 pass
        # 改用更精细的 rule_pkg：只允许 attending / chief
        pkg_strict = dict(rule_pkg)
        pkg_strict["entries"] = [
            dict(e) for e in rule_pkg["entries"] if e["atc5"] == "J01DB01"
        ]
        pkg_strict["entries"][0]["allowed_quals"] = ["attending", "chief"]
        d2 = decide(
            make_order(atc_code="J01DB01", prescriber_qual="associate_chief"),
            pkg_strict,
        )
        assert d2.status == STATUS_BLOCK
        assert d2.severity == SEVERITY_HIGH
        assert d2.reason == REASON_QUAL_NOT_ALLOWED
        assert d2.push_alert is True
        assert d2.enqueue_alert is True

    def test_block_restricted_resident_low_qual(self, make_order, rule_pkg):
        """restricted + resident → block / med (等级偏低)。"""
        d = decide(make_order(atc_code="J01DB01", prescriber_qual="resident"), rule_pkg)
        assert d.status == STATUS_BLOCK
        assert d.severity == SEVERITY_MED
        assert d.reason == REASON_RESTRICTED_QUAL_TOO_LOW
        assert d.atc_tier == "restricted"
        assert d.push_alert is True
        assert d.enqueue_alert is True
        assert d.extra.get("min_qual_required") == "attending"

    def test_block_invalid_tier(self, make_order, rule_pkg):
        """tier 字段非法 → block / high。"""
        pkg = dict(rule_pkg)
        pkg["entries"] = [
            dict(e) for e in rule_pkg["entries"] if e["atc5"] == "J01CA00"
        ]
        pkg["entries"][0]["tier"] = "restricted-but-not-real"  # 非法值
        d = decide(make_order(atc_code="J01CA00"), pkg)
        assert d.status == STATUS_BLOCK
        assert d.severity == SEVERITY_HIGH
        assert d.reason == REASON_INVALID_TIER
        assert d.extra.get("raw_tier") == "restricted-but-not-real"

    def test_escalate_special_chief(self, make_order, rule_pkg):
        """special + chief → escalate（chief 需走感染科会诊）。"""
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        assert d.status == STATUS_ESCALATE
        assert d.severity == SEVERITY_LOW
        assert d.reason == REASON_SPECIAL_NEEDS_MDT
        assert d.push_alert is False  # escalate 不立即 push，走 MDT
        assert d.enqueue_alert is True
        assert d.extra.get("recommended_action") == "trigger_mdt_consultation"

    def test_escalate_special_resident(self, make_order, rule_pkg):
        """special + resident → escalate（任何非 infection_md 均 escalate）。"""
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="resident"), rule_pkg)
        assert d.status == STATUS_ESCALATE
        assert d.severity == SEVERITY_LOW
        assert d.reason == REASON_SPECIAL_NEEDS_MDT

    def test_no_rule_pkg_advisory_pass(self, make_order):
        """rule_pkg is None → advisory pass（生产不应出现，仅兜底）。"""
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), None)
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.reason == REASON_NO_RULE_PKG
        assert d.push_alert is False
        assert d.enqueue_alert is False
        assert "no_rule_pkg" in d.extra.get("note", "")


# ---------------------------------------------------------------------------
# B · severity 评级（classify_severity 工具）
# ---------------------------------------------------------------------------


class TestSeverityClassification:
    """classify_severity 工具与 Decision.severity 字段对齐。"""

    def test_block_atc_not_in_catalog_is_high(self):
        assert (
            classify_severity(
                STATUS_BLOCK, "attending", "non_restricted", REASON_ATC_NOT_IN_CATALOG
            )
            == SEVERITY_HIGH
        )

    def test_block_invalid_tier_is_high(self):
        assert (
            classify_severity(
                STATUS_BLOCK, "attending", "weird_tier", REASON_INVALID_TIER
            )
            == SEVERITY_HIGH
        )

    def test_block_qual_not_allowed_is_high(self):
        assert (
            classify_severity(
                STATUS_BLOCK, "chief", "non_restricted", REASON_QUAL_NOT_ALLOWED
            )
            == SEVERITY_HIGH
        )

    def test_block_restricted_qual_too_low_is_med(self):
        assert (
            classify_severity(
                STATUS_BLOCK, "resident", "restricted", REASON_RESTRICTED_QUAL_TOO_LOW
            )
            == SEVERITY_MED
        )

    def test_escalate_is_low(self):
        assert (
            classify_severity(
                STATUS_ESCALATE, "chief", "special", REASON_SPECIAL_NEEDS_MDT
            )
            == SEVERITY_LOW
        )

    def test_pass_is_low(self):
        assert (
            classify_severity(STATUS_PASS, "attending", "non_restricted", REASON_WITHIN_POLICY)
            == SEVERITY_LOW
        )

    def test_severity_decision_alignment(self, make_order, rule_pkg):
        """classify_severity 与 decide().severity 在所有路径上一致。"""
        cases = [
            ("J01CA00", "attending", STATUS_PASS, SEVERITY_LOW),
            ("J01DB01", "attending", STATUS_PASS, SEVERITY_LOW),
            ("J01XA01", "infection_md", STATUS_PASS, SEVERITY_LOW),
            ("Z99ZZ99", "attending", STATUS_BLOCK, SEVERITY_HIGH),
            ("J01DB01", "resident", STATUS_BLOCK, SEVERITY_MED),
            ("J01XA01", "chief", STATUS_ESCALATE, SEVERITY_LOW),
        ]
        for atc, qual, exp_status, exp_sev in cases:
            d = decide(make_order(atc_code=atc, prescriber_qual=qual), rule_pkg)
            assert d.status == exp_status, f"atc={atc} qual={qual}"
            assert d.severity == exp_sev, f"atc={atc} qual={qual}"
            classified = classify_severity(d.status, qual, d.atc_tier, d.reason)
            assert classified == d.severity, (
                f"classify_severity 与 decide 不一致: "
                f"atc={atc} qual={qual} d.severity={d.severity} classified={classified}"
            )


# ---------------------------------------------------------------------------
# C · MDT 会诊工单生成（generate_mdt_ticket）
# ---------------------------------------------------------------------------


class TestMDTTicketGeneration:
    """MDT 会诊工单占位结构生成。"""

    def test_reject_non_escalate_decision(self, make_order, rule_pkg):
        d_pass = decide(make_order(atc_code="J01CA00", prescriber_qual="attending"), rule_pkg)
        with pytest.raises(ValueError, match="仅接受 escalate"):
            generate_mdt_ticket(d_pass)

        d_block = decide(make_order(atc_code="Z99ZZ99", prescriber_qual="attending"), rule_pkg)
        with pytest.raises(ValueError, match="仅接受 escalate"):
            generate_mdt_ticket(d_block)

    def test_default_ticket_fields(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        ticket = generate_mdt_ticket(d)

        assert isinstance(ticket, MDTConsultationTicket)
        # 工单号格式：mdt-<12 字符 hex>
        assert re.match(r"^mdt-[0-9a-f]{12}$", ticket.ticket_id)
        assert ticket.hospital_id == "<EXAMPLE_HOSPITAL_ID>"
        assert ticket.responsible_dept == "感染科MDT室"
        assert ticket.atc_code == "J01XA01"
        assert ticket.atc_tier == "special"
        assert ticket.prescriber_qual == "chief"
        assert ticket.order_id == "<EXAMPLE_ORDER_001>"
        assert ticket.decision_reason == REASON_SPECIAL_NEEDS_MDT
        assert ticket.recommended_action == "trigger_mdt_consultation"
        assert ticket.severity == SEVERITY_LOW
        assert ticket.response_due_hours == DEFAULT_MDT_RESPONSE_HOURS
        assert ticket.response_due_hours == 24
        # created_at 格式：YYYYMMDDTHHMMSSZ
        assert re.match(r"^\d{8}T\d{6}Z$", ticket.created_at)
        # 引用回原始决策
        assert ticket.source_decision is d

    def test_custom_ticket_parameters(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="attending"), rule_pkg)
        ticket = generate_mdt_ticket(
            d,
            hospital_id="<EXAMPLE_CUSTOM_HOSPITAL>",
            responsible_dept="医务科",
            response_due_hours=12,
            recommended_action="review_by_pharmacy",
        )
        assert ticket.hospital_id == "<EXAMPLE_CUSTOM_HOSPITAL>"
        assert ticket.responsible_dept == "医务科"
        assert ticket.response_due_hours == 12
        assert ticket.recommended_action == "review_by_pharmacy"

    def test_ticket_id_unique(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        t1 = generate_mdt_ticket(d)
        t2 = generate_mdt_ticket(d)
        assert t1.ticket_id != t2.ticket_id

    def test_ticket_as_dict_roundtrip(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        ticket = generate_mdt_ticket(d)
        d_dict = ticket.as_dict()
        assert d_dict["ticket_id"] == ticket.ticket_id
        assert d_dict["atc_code"] == "J01XA01"
        assert d_dict["source_decision"] == d.as_dict()
        # 嵌套 Decision 完整保留
        assert d_dict["source_decision"]["status"] == STATUS_ESCALATE


# ---------------------------------------------------------------------------
# D · push_alert 副作用统一入口
# ---------------------------------------------------------------------------


class TestPushAlert:
    """push_alert 副作用统一入口。"""

    def test_block_triggers_push_and_enqueue(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="Z99ZZ99"), rule_pkg)
        push_fn = MagicMock(return_value=True)
        enqueue_fn = MagicMock()
        result = push_alert(d, push_alert_fn=push_fn, enqueue_alert_fn=enqueue_fn)

        assert isinstance(result, AlertResult)
        assert result.pushed_to_his is True
        assert result.enqueued is True
        assert result.mdt_ticket is None
        assert result.error is None
        push_fn.assert_called_once()
        # 验证 AlertPayload 第一个参数
        args, _ = push_fn.call_args
        assert args[0] == d.order_id
        assert isinstance(args[1], AlertPayload)
        assert args[1].decision == STATUS_BLOCK
        enqueue_fn.assert_called_once()

    def test_escalate_triggers_enqueue_and_mdt(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        push_fn = MagicMock(return_value=True)
        enqueue_fn = MagicMock()
        result = push_alert(d, push_alert_fn=push_fn, enqueue_alert_fn=enqueue_fn)

        # escalate 不应 push_alert，但应 enqueue + 生成 MDT 工单
        assert result.pushed_to_his is False
        assert result.enqueued is True
        assert isinstance(result.mdt_ticket, MDTConsultationTicket)
        assert result.mdt_ticket.atc_code == "J01XA01"
        assert result.error is None
        push_fn.assert_not_called()  # escalate.push_alert == False
        enqueue_fn.assert_called_once()

    def test_pass_does_not_trigger_side_effects(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01CA00"), rule_pkg)
        push_fn = MagicMock(return_value=True)
        enqueue_fn = MagicMock()
        result = push_alert(d, push_alert_fn=push_fn, enqueue_alert_fn=enqueue_fn)

        assert result.pushed_to_his is False
        assert result.enqueued is False
        assert result.mdt_ticket is None
        assert result.error is None
        push_fn.assert_not_called()
        enqueue_fn.assert_not_called()

    def test_push_alert_exception_recorded_in_error(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="Z99ZZ99"), rule_pkg)
        push_fn = MagicMock(side_effect=RuntimeError("HIS 不可达"))
        enqueue_fn = MagicMock()
        result = push_alert(d, push_alert_fn=push_fn, enqueue_alert_fn=enqueue_fn)

        assert result.pushed_to_his is False
        assert result.error is not None
        assert "HIS 不可达" in result.error
        # 副作用异常不阻塞后续
        assert result.enqueued is True  # enqueue 仍执行
        enqueue_fn.assert_called_once()

    def test_enqueue_exception_recorded_in_error(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="Z99ZZ99"), rule_pkg)
        push_fn = MagicMock(return_value=True)
        enqueue_fn = MagicMock(side_effect=RuntimeError("queue 满"))
        result = push_alert(d, push_alert_fn=push_fn, enqueue_alert_fn=enqueue_fn)

        assert result.pushed_to_his is True
        assert result.enqueued is False
        assert "queue 满" in (result.error or "")

    def test_custom_mdt_factory_used_when_provided(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        custom_ticket = MDTConsultationTicket(
            ticket_id="mdt-custom-0001",
            hospital_id="<EXAMPLE_CUSTOM>",
            responsible_dept="<DEPT>",
            atc_code="J01XA01",
            atc_tier="special",
            prescriber_qual="chief",
            order_id=d.order_id,
            decision_reason=REASON_SPECIAL_NEEDS_MDT,
            recommended_action="custom_action",
            severity=SEVERITY_LOW,
            response_due_hours=6,
            source_decision=d,
            created_at="20260629T120000Z",
        )
        factory = MagicMock(return_value=custom_ticket)
        result = push_alert(d, mdt_ticket_factory=factory)
        factory.assert_called_once_with(d)
        assert result.mdt_ticket is custom_ticket

    def test_push_alert_result_as_dict(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        result = push_alert(d)
        d_dict = result.as_dict()
        assert d_dict["decision"]["status"] == STATUS_ESCALATE
        assert d_dict["enqueued"] is False  # 未注入 enqueue_fn
        assert d_dict["mdt_ticket"] is not None
        assert d_dict["error"] is None

    def test_no_callbacks_provided_is_safe(self, make_order, rule_pkg):
        """所有 callback 为 None → 副作用全空，MDT 工单仍生成。"""
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        result = push_alert(d)  # 无任何 callback
        assert result.pushed_to_his is False
        assert result.enqueued is False
        assert result.mdt_ticket is not None  # 默认 factory 仍生成
        assert result.error is None


# ---------------------------------------------------------------------------
# E · decide_with_mdt 便捷封装
# ---------------------------------------------------------------------------


class TestDecideWithMdt:
    """decide_with_mdt 一站式：decide + push_alert 副作用。"""

    def test_escalate_returns_mdt_ticket(self, make_order, rule_pkg):
        d, ticket = decide_with_mdt(
            make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg
        )
        assert d.status == STATUS_ESCALATE
        assert isinstance(ticket, MDTConsultationTicket)
        assert ticket.atc_code == "J01XA01"

    def test_block_returns_no_ticket(self, make_order, rule_pkg):
        d, ticket = decide_with_mdt(
            make_order(atc_code="Z99ZZ99", prescriber_qual="attending"), rule_pkg
        )
        assert d.status == STATUS_BLOCK
        assert ticket is None  # block 不生成 MDT 工单

    def test_pass_returns_no_ticket(self, make_order, rule_pkg):
        d, ticket = decide_with_mdt(
            make_order(atc_code="J01CA00", prescriber_qual="attending"), rule_pkg
        )
        assert d.status == STATUS_PASS
        assert ticket is None

    def test_callbacks_propagate(self, make_order, rule_pkg):
        push_fn = MagicMock(return_value=True)
        enqueue_fn = MagicMock()
        d, ticket = decide_with_mdt(
            make_order(atc_code="J01XA01", prescriber_qual="chief"),
            rule_pkg,
            push_alert_fn=push_fn,
            enqueue_alert_fn=enqueue_fn,
        )
        push_fn.assert_not_called()  # escalate.push_alert = False
        enqueue_fn.assert_called_once()
        assert ticket is not None


# ---------------------------------------------------------------------------
# F · REASON_* 常量与 Decision 字段对齐
# ---------------------------------------------------------------------------


class TestReasonConstants:
    """REASON_* 常量值与状态机输出 reason 字符串严格对齐。"""

    def test_reason_constants_match_decide(self, make_order, rule_pkg):
        cases = [
            ("J01CA00", "attending", REASON_WITHIN_POLICY),
            ("J01DB01", "attending", REASON_WITHIN_POLICY),
            ("J01XA01", "infection_md", REASON_WITHIN_POLICY),
            ("Z99ZZ99", "attending", REASON_ATC_NOT_IN_CATALOG),
            ("J01DB01", "resident", REASON_RESTRICTED_QUAL_TOO_LOW),
            ("J01XA01", "chief", REASON_SPECIAL_NEEDS_MDT),
        ]
        for atc, qual, exp_reason in cases:
            d = decide(make_order(atc_code=atc, prescriber_qual=qual), rule_pkg)
            assert d.reason == exp_reason, f"atc={atc} qual={qual}"

    def test_invalid_tier_uses_constant(self, make_order, rule_pkg):
        pkg = dict(rule_pkg)
        pkg["entries"] = [dict(e) for e in rule_pkg["entries"] if e["atc5"] == "J01CA00"]
        pkg["entries"][0]["tier"] = "bogus"
        d = decide(make_order(atc_code="J01CA00"), pkg)
        assert d.reason == REASON_INVALID_TIER

    def test_no_rule_pkg_uses_constant(self, make_order):
        d = decide(make_order(atc_code="J01CA00"), None)
        assert d.reason == REASON_NO_RULE_PKG


# ---------------------------------------------------------------------------
# G · 反拟真纪律（无真实住院号 / 批号 / 患者姓名）
# ---------------------------------------------------------------------------


class TestAntiRealism:
    """反拟真：所有示例数据使用占位符，无真实身份信息。"""

    def test_default_hospital_id_is_placeholder(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01CA00", prescriber_qual="attending"), rule_pkg)
        assert d.hospital_id == "<EXAMPLE_HOSPITAL_ID>"
        assert d.order_id == "<EXAMPLE_ORDER_001>"
        assert "<EXAMPLE_PATIENT_001>" in make_order().patient_pseudo_id

    def test_mdt_ticket_default_uses_placeholder(self, make_order, rule_pkg):
        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        ticket = generate_mdt_ticket(d)
        assert ticket.hospital_id == "<EXAMPLE_HOSPITAL_ID>"
        assert "<EXAMPLE" in ticket.order_id

    def test_no_real_drug_names_in_reasons(self, make_order, rule_pkg):
        """reason 字符串不包含任何真实药名。"""
        d = decide(make_order(atc_code="Z99ZZ99"), rule_pkg)
        for forbidden in ["万古", "美罗培南", "亚胺培南", "头孢", "青霉素"]:
            assert forbidden not in d.reason
            assert forbidden not in d.extra.get("hint", "")

    def test_decision_serializable_to_jsonl(self, make_order, rule_pkg):
        """Decision 可 JSON 序列化（execution_chain 接入要求）。"""
        import json

        from antibiotic_rule_fleet_agent.interceptor import decision_to_jsonl

        d = decide(make_order(atc_code="J01XA01", prescriber_qual="chief"), rule_pkg)
        line = decision_to_jsonl(d)
        # JSONL 单行无换行
        assert "\n" not in line
        parsed = json.loads(line)
        assert parsed["status"] == STATUS_ESCALATE
        assert parsed["severity"] == SEVERITY_LOW
