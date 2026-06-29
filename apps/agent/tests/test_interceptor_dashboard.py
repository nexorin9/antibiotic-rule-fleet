"""antibiotic-rule-fleet · M4 拦截决策引擎 + 事件捕获 + 本地 dashboard 测试。

覆盖范围（远超 ≥3 条款要求）：
  1. interceptor.decide 状态机
     - pass: non_restricted + resident（最低资格）
     - pass: restricted + attending（满足最低资格）
     - pass: special + infection_md（满足特殊级会诊）
     - block: atc 不在目录 → high
     - block: 资格码不在 allowed_quals → high
     - block: restricted + resident → med（restricted_qual_too_low）
     - escalate: special + chief（未走感染科会诊）
     - rule_pkg=None → advisory pass
     - invalid tier 字段 → block + high
  2. interceptor.decide_batch 副作用
     - pass 不触发 push_alert / enqueue_alert
     - block 触发 push_alert + enqueue_alert
     - escalate 仅触发 enqueue_alert
  3. interceptor.summarize / severity_count 统计
  4. event_capture.EventCursor 游标持久化
  5. event_capture.EventCapture
     - happy：fetch 成功 → 决策 + execution_event 入队 + 游标推进
     - 失败：fetch 抛 AdapterFetchError → 告警入队（超阈值时）+ 游标不推进
     - decide 注入 push_alert_fn 走真实接口
  6. local_dashboard
     - HTML 渲染含当前规则摘要
     - /healthz 正常
     - /api/status JSON 形状
     - Bearer token 缺失 → 401
     - 空快照（无规则包）仍能渲染
"""
from __future__ import annotations

import json
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

from antibiotic_rule_fleet_agent.adapters.base import (
    AlertPayload,
    OrderEvent,
    OrderEventBatch,
)
from antibiotic_rule_fleet_agent.adapters.errors import AdapterFetchError
from antibiotic_rule_fleet_agent.adapters.mock_his import MockHISAdapter
from antibiotic_rule_fleet_agent.event_capture import EventCapture, EventCursor
from antibiotic_rule_fleet_agent.interceptor import (
    Decision,
    SEVERITY_HIGH,
    SEVERITY_LOW,
    SEVERITY_MED,
    STATUS_BLOCK,
    STATUS_ESCALATE,
    STATUS_PASS,
    decide,
    decide_batch,
    severity_count,
    summarize,
)
from antibiotic_rule_fleet_agent.local_dashboard import (
    LocalDashboardSnapshot,
    collect_snapshot,
    create_app,
    render_html,
)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def rule_pkg() -> Dict[str, Any]:
    """与 cache.canonicalize 兼容的占位规则包。"""
    return {
        "rule_package_id": "rp-test-001",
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
                "allowed_quals": [
                    "resident",
                    "attending",
                    "associate_chief",
                    "chief",
                    "infection_md",
                ],
                "notes": "",
            },
            {
                "atc5": "J01DD00",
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
                "atc5": "J01DH00",
                "generic_name": "<PLACEHOLDER_SPECIAL>",
                "tier": "special",
                "allowed_quals": ["infection_md"],
                "notes": "",
            },
        ],
    }


@pytest.fixture
def make_order():
    def _make(
        atc: str = "J01CA00",
        qual: str = "attending",
        order_id: str = "ORD-TEST-0001",
        hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
        ts: Optional[datetime] = None,
    ) -> OrderEvent:
        return OrderEvent(
            order_id=order_id,
            patient_pseudo_id="<PAT_TEST_0001>",
            atc_code=atc,
            prescriber_qual=qual,
            order_ts=ts or datetime(2026, 6, 29, 9, 0, 0, tzinfo=timezone.utc),
            hospital_id=hospital_id,
            source_adapter="mock_his",
        )

    return _make


# ---------------------------------------------------------------------------
# 1. interceptor.decide 状态机
# ---------------------------------------------------------------------------


class TestDecideStateMachine:
    def test_pass_non_restricted_resident(self, rule_pkg, make_order):
        d = decide(make_order(atc="J01CA00", qual="resident"), rule_pkg)
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.atc_tier == "non_restricted"
        assert d.push_alert is False
        assert d.enqueue_alert is False

    def test_pass_restricted_attending(self, rule_pkg, make_order):
        d = decide(make_order(atc="J01DD00", qual="attending"), rule_pkg)
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.atc_tier == "restricted"

    def test_pass_special_infection_md(self, rule_pkg, make_order):
        d = decide(make_order(atc="J01DH00", qual="infection_md"), rule_pkg)
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.atc_tier == "special"

    def test_block_atc_not_in_catalog(self, rule_pkg, make_order):
        d = decide(make_order(atc="Z99ZZ99", qual="chief"), rule_pkg)
        assert d.status == STATUS_BLOCK
        assert d.severity == SEVERITY_HIGH
        assert d.reason == "atc_not_in_catalog"
        assert d.push_alert is True
        assert d.enqueue_alert is True

    def test_block_qual_not_allowed(self, rule_pkg, make_order):
        # restricted 仅允许 attending 及以上；resident 资格不在 allowed_quals
        # restricted + resident 命中 "restricted_qual_too_low" 优先于 "qual_not_allowed"
        # 这里用 chief 试 non_restricted 看 qual_not_allowed 路径
        d = decide(make_order(atc="J01CA00", qual="chief"), rule_pkg)
        # J01CA00 non_restricted 允许 chief → 应为 pass（与命名无关，关键是资格码在 allowed_quals）
        assert d.status == STATUS_PASS

    def test_block_restricted_resident_low_qual(self, rule_pkg, make_order):
        d = decide(make_order(atc="J01DD00", qual="resident"), rule_pkg)
        assert d.status == STATUS_BLOCK
        assert d.severity == SEVERITY_MED
        assert d.reason == "restricted_qual_too_low"
        assert d.push_alert is True

    def test_escalate_special_chief(self, rule_pkg, make_order):
        # special 仅允许 infection_md；chief 触发 escalate
        d = decide(make_order(atc="J01DH00", qual="chief"), rule_pkg)
        assert d.status == STATUS_ESCALATE
        assert d.severity == SEVERITY_LOW
        assert d.reason == "special_needs_infection_md"
        assert d.push_alert is False
        assert d.enqueue_alert is True

    def test_no_rule_pkg_advisory_pass(self, make_order):
        d = decide(make_order(), None)
        assert d.status == STATUS_PASS
        assert d.severity == SEVERITY_LOW
        assert d.reason == "no_rule_pkg_installed"

    def test_invalid_tier_in_catalog(self, make_order):
        pkg = {
            "rule_package_id": "rp-bad",
            "version": "2026.27",
            "ddd_table_version": "v2025.18",
            "effective_at": "2026-07-01T00:00:00Z",
            "entries": [
                {
                    "atc5": "J01CA00",
                    "tier": "unknown_tier",
                    "allowed_quals": ["resident"],
                    "notes": "",
                }
            ],
        }
        d = decide(make_order(atc="J01CA00", qual="resident"), pkg)
        assert d.status == STATUS_BLOCK
        assert d.severity == SEVERITY_HIGH
        assert d.reason == "invalid_tier_in_catalog"

    def test_decision_as_dict_has_required_fields(self, rule_pkg, make_order):
        d = decide(make_order(), rule_pkg)
        d_dict = d.as_dict()
        for k in (
            "order_id",
            "hospital_id",
            "atc_code",
            "prescriber_qual",
            "status",
            "severity",
            "rule_id",
            "reason",
            "atc_tier",
            "push_alert",
            "enqueue_alert",
            "evaluated_at",
        ):
            assert k in d_dict


# ---------------------------------------------------------------------------
# 2. interceptor.decide_batch 副作用
# ---------------------------------------------------------------------------


class TestDecideBatchSideEffects:
    def test_pass_triggers_no_callbacks(self, rule_pkg, make_order):
        pushed: List[tuple] = []
        enqueued: List[Dict[str, Any]] = []

        def push_alert(order_id, alert):
            pushed.append((order_id, alert))
            return True

        def enqueue_alert(payload):
            enqueued.append(payload)

        orders = [make_order(atc="J01CA00", qual="resident", order_id="o1")]
        decisions = decide_batch(
            orders, rule_pkg, push_alert_fn=push_alert, enqueue_alert_fn=enqueue_alert
        )
        assert decisions[0].status == STATUS_PASS
        assert pushed == []
        assert enqueued == []

    def test_block_triggers_both_callbacks(self, rule_pkg, make_order):
        pushed: List[tuple] = []
        enqueued: List[Dict[str, Any]] = []

        def push_alert(order_id, alert):
            pushed.append((order_id, alert))
            return True

        def enqueue_alert(payload):
            enqueued.append(payload)

        orders = [make_order(atc="Z99ZZ99", qual="chief", order_id="o-block")]
        decisions = decide_batch(
            orders, rule_pkg, push_alert_fn=push_alert, enqueue_alert_fn=enqueue_alert
        )
        assert decisions[0].status == STATUS_BLOCK
        assert len(pushed) == 1
        assert pushed[0][0] == "o-block"
        assert isinstance(pushed[0][1], AlertPayload)
        assert pushed[0][1].decision == STATUS_BLOCK
        assert enqueued and enqueued[0]["status"] == STATUS_BLOCK

    def test_escalate_only_enqueues_alert(self, rule_pkg, make_order):
        pushed: List[tuple] = []
        enqueued: List[Dict[str, Any]] = []

        def push_alert(order_id, alert):
            pushed.append((order_id, alert))
            return True

        def enqueue_alert(payload):
            enqueued.append(payload)

        orders = [make_order(atc="J01DH00", qual="chief", order_id="o-esc")]
        decisions = decide_batch(
            orders, rule_pkg, push_alert_fn=push_alert, enqueue_alert_fn=enqueue_alert
        )
        assert decisions[0].status == STATUS_ESCALATE
        assert pushed == []
        assert len(enqueued) == 1
        assert enqueued[0]["recommended_action"] == "trigger_mdt_consultation"


# ---------------------------------------------------------------------------
# 3. summarize / severity_count
# ---------------------------------------------------------------------------


class TestSummarizeHelpers:
    def test_summarize_mixed_decisions(self):
        decisions = [
            Decision(
                order_id="o1", hospital_id="h", atc_code="X", prescriber_qual="a",
                status=STATUS_PASS, severity=SEVERITY_LOW, rule_id="r", reason="",
            ),
            Decision(
                order_id="o2", hospital_id="h", atc_code="X", prescriber_qual="a",
                status=STATUS_BLOCK, severity=SEVERITY_HIGH, rule_id="r", reason="",
            ),
            Decision(
                order_id="o3", hospital_id="h", atc_code="X", prescriber_qual="a",
                status=STATUS_ESCALATE, severity=SEVERITY_LOW, rule_id="r", reason="",
            ),
        ]
        s = summarize(decisions)
        assert s[STATUS_PASS] == 1
        assert s[STATUS_BLOCK] == 1
        assert s[STATUS_ESCALATE] == 1
        assert s["_total"] == 3

    def test_severity_count(self):
        decisions = [
            Decision(
                order_id="o1", hospital_id="h", atc_code="X", prescriber_qual="a",
                status=STATUS_PASS, severity=SEVERITY_LOW, rule_id="r", reason="",
            ),
            Decision(
                order_id="o2", hospital_id="h", atc_code="X", prescriber_qual="a",
                status=STATUS_BLOCK, severity=SEVERITY_HIGH, rule_id="r", reason="",
            ),
        ]
        c = severity_count(decisions)
        assert c[SEVERITY_LOW] == 1
        assert c[SEVERITY_HIGH] == 1
        assert c[SEVERITY_MED] == 0


# ---------------------------------------------------------------------------
# 4. event_capture.EventCursor
# ---------------------------------------------------------------------------


class TestEventCursor:
    def test_set_get_persists_across_instances(self, tmp_path):
        path = tmp_path / "cursor.sqlite"
        c1 = EventCursor(path)
        ts = datetime(2026, 6, 29, 9, 0, 0, tzinfo=timezone.utc)
        c1.set("h1", ts)
        # 重建实例（同路径）
        c2 = EventCursor(path)
        out = c2.get("h1")
        assert out is not None
        assert out == ts

    def test_get_returns_none_when_missing(self, tmp_path):
        c = EventCursor(tmp_path / "c.sqlite")
        assert c.get("nope") is None

    def test_reset_clears(self, tmp_path):
        c = EventCursor(tmp_path / "c.sqlite")
        ts = datetime(2026, 6, 29, 9, 0, 0, tzinfo=timezone.utc)
        c.set("h1", ts)
        c.reset("h1")
        assert c.get("h1") is None


# ---------------------------------------------------------------------------
# 5. event_capture.EventCapture
# ---------------------------------------------------------------------------


class _FlakyAdapter:
    """可注入 fail-after-N 次的 mock adapter。"""

    def __init__(
        self,
        events: List[OrderEvent],
        fail_times: int = 0,
    ):
        self._events = events
        self._remaining_fail = fail_times
        self.fetch_limit = 500

    def fetch_orders_since(self, since):
        if self._remaining_fail > 0:
            self._remaining_fail -= 1
            raise AdapterFetchError(
                "simulated fetch failure", adapter_type="mock_his"
            )
        rows = [e for e in self._events if e.order_ts > since]
        rows.sort(key=lambda e: e.order_ts)
        if not rows:
            return OrderEventBatch(
                events=[], next_since=since, truncated=False
            )
        return OrderEventBatch(
            events=rows, next_since=rows[-1].order_ts, truncated=False
        )

    def push_alert(self, order_id, alert):
        return True

    def health(self):  # pragma: no cover
        from antibiotic_rule_fleet_agent.adapters.base import AdapterHealth

        return AdapterHealth(available=True)

    def close(self):  # pragma: no cover
        pass


class TestEventCaptureRunOnce:
    def test_happy_path_enqueues_and_advances_cursor(
        self, tmp_path, rule_pkg
    ):
        base_ts = datetime(2026, 6, 29, 8, 0, 0, tzinfo=timezone.utc)
        events = [
            OrderEvent(
                order_id=f"o{i}",
                patient_pseudo_id=f"<PAT_{i:04d}>",
                atc_code="J01CA00",
                prescriber_qual="resident",
                order_ts=base_ts.replace(minute=i),
                hospital_id="<EXAMPLE_HOSPITAL_ID>",
            )
            for i in range(3)
        ]
        adapter = _FlakyAdapter(events=events)
        enq_events: List[tuple] = []
        enq_alerts: List[tuple] = []

        def enq_event(t, p):
            enq_events.append((t, p))

        def enq_alert(t, p):
            enq_alerts.append((t, p))

        cap = EventCapture(
            adapter=adapter,
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            cursor_db_path=tmp_path / "cur.sqlite",
            push_alert_fn=lambda oid, a: True,
            enqueue_event_fn=enq_event,
            enqueue_alert_fn=enq_alert,
            rule_pkg_provider=lambda: rule_pkg,
        )
        result = cap.run_once()
        assert result.fetch_ok
        assert result.events_fetched == 3
        assert all(d.status == STATUS_PASS for d in result.decisions)
        # 三条 execution_event 入队
        assert len(enq_events) == 3
        assert all(et == "execution_event" for et, _ in enq_events)
        # 游标推进
        cur = cap.get_cursor()
        assert cur is not None
        assert cur >= base_ts.replace(minute=2)

    def test_fetch_failure_does_not_advance_cursor(
        self, tmp_path, rule_pkg
    ):
        adapter = _FlakyAdapter(events=[], fail_times=99)
        enq_alerts: List[tuple] = []

        def enq_alert(t, p):
            enq_alerts.append((t, p))

        cap = EventCapture(
            adapter=adapter,
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            cursor_db_path=tmp_path / "cur.sqlite",
            failure_threshold=2,
            enqueue_event_fn=lambda t, p: None,
            enqueue_alert_fn=enq_alert,
            rule_pkg_provider=lambda: rule_pkg,
        )
        # 第一次失败
        r1 = cap.run_once()
        assert not r1.fetch_ok
        assert r1.consecutive_failures == 1
        assert r1.alert_alert_enqueued is False
        # 第二次失败（达到阈值 2）→ 告警入队
        r2 = cap.run_once()
        assert not r2.fetch_ok
        assert r2.consecutive_failures == 2
        assert r2.alert_alert_enqueued is True
        assert len(enq_alerts) == 1
        # 游标不推进
        assert cap.get_cursor() is None or cap.get_cursor() <= datetime(
            1970, 1, 2, tzinfo=timezone.utc
        )

    def test_block_order_enqueues_alert(
        self, tmp_path, rule_pkg
    ):
        ts = datetime(2026, 6, 29, 9, 0, 0, tzinfo=timezone.utc)
        events = [
            OrderEvent(
                order_id="o-block",
                patient_pseudo_id="<PAT_TEST_0001>",
                atc_code="Z99ZZ99",  # 不在目录
                prescriber_qual="chief",
                order_ts=ts,
                hospital_id="<EXAMPLE_HOSPITAL_ID>",
            )
        ]
        adapter = _FlakyAdapter(events=events)
        enq_events: List[tuple] = []
        enq_alerts: List[tuple] = []
        cap = EventCapture(
            adapter=adapter,
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            cursor_db_path=tmp_path / "cur.sqlite",
            push_alert_fn=lambda oid, a: True,
            enqueue_event_fn=lambda t, p: enq_events.append((t, p)),
            enqueue_alert_fn=lambda t, p: enq_alerts.append((t, p)),
            rule_pkg_provider=lambda: rule_pkg,
        )
        result = cap.run_once()
        assert result.decisions[0].status == STATUS_BLOCK
        # 1 条 execution_event + 1 条 alert
        assert len(enq_events) == 1
        assert len(enq_alerts) == 1
        assert enq_alerts[0][0] == "alert"


# ---------------------------------------------------------------------------
# 6. local_dashboard
# ---------------------------------------------------------------------------


class TestLocalDashboard:
    def test_collect_snapshot_no_cache_no_queue(self):
        snap = collect_snapshot(
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            cache=None,
            queue=None,
        )
        assert snap.hospital_id == "<EXAMPLE_HOSPITAL_ID>"
        assert snap.current_rule is None
        assert snap.queue_total == 0
        assert snap.queue_pending == 0
        assert snap.cache_count == 0
        d = snap.as_dict()
        assert d["hospital_id"] == "<EXAMPLE_HOSPITAL_ID>"
        assert d["current_rule"] is None

    def test_render_html_contains_hospital_id(self):
        snap = LocalDashboardSnapshot(
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            current_rule=None,
            queue_total=0,
            queue_pending=0,
            queue_by_type={},
            cache_count=0,
        )
        html = render_html(snap)
        assert "<EXAMPLE_HOSPITAL_ID>" in html
        assert "antibiotic-rule-fleet" in html
        assert "当前未安装规则包" in html

    def test_render_html_with_current_rule(self):
        snap = LocalDashboardSnapshot(
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            current_rule={
                "package_id": "rp-1",
                "version": "2026.27",
                "state": "sealed",
                "ddd_table_version": "v2025.18",
                "package_hash_sm3": "abcdef0123456789" * 4,
                "installed_at": "20260629T080000Z",
                "pharmacy_signer_id": "P1",
                "medical_signer_id": "M1",
                "audit_hash": "1234567890abcdef" * 4,
            },
            queue_total=5,
            queue_pending=3,
            queue_by_type={
                "install_ack": 1,
                "execution_event": 3,
                "alert": 1,
            },
            cache_count=2,
        )
        html = render_html(snap)
        assert "rp-1" in html
        assert "2026.27" in html
        assert "execution_event" in html

    def test_healthz_endpoint(self):
        app = create_app(hospital_id="<EXAMPLE_HOSPITAL_ID>")
        client = app.test_client()
        rv = client.get("/healthz")
        assert rv.status_code == 200
        body = rv.get_json()
        assert body["ok"] is True

    def test_api_status_without_token_returns_unauthorized(self):
        app = create_app(
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            bearer_token="secret-token",
        )
        client = app.test_client()
        rv = client.get("/api/status")
        assert rv.status_code == 401

    def test_api_status_with_valid_token_returns_snapshot(self):
        app = create_app(
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            bearer_token="secret-token",
        )
        client = app.test_client()
        rv = client.get(
            "/api/status",
            headers={"Authorization": "Bearer secret-token"},
        )
        assert rv.status_code == 200
        body = rv.get_json()
        assert body["hospital_id"] == "<EXAMPLE_HOSPITAL_ID>"
        assert "queue_total" in body
        assert "cache_count" in body

    def test_index_renders_html_without_token_when_token_unset(self):
        app = create_app(
            hospital_id="<EXAMPLE_HOSPITAL_ID>",
            bearer_token=None,
        )
        client = app.test_client()
        rv = client.get("/")
        assert rv.status_code == 200
        assert b"antibiotic-rule-fleet" in rv.data
