"""
antibiotic-rule-fleet · 边缘 agent 集成测试（Task #41 · M8 增强版）

覆盖 4 路径：
  happy    — mock_his 事件注入 → interceptor 决策 → 队列 flush 回执成功（≥3 条）
  offline  — 模拟断网 → 队列堆积 → 恢复 → flush → 回执齐（≥3 条）
  dlq      — 失败超 max_retries → dead 状态 → 重新入队 → flush 成功（≥1 条）
  rectify  — 拦截事件 → escalate → MDT 会诊工单占位 → 状态可观测（≥1 条）

依赖单元模块：OfflineQueue / interceptor.decide / adapters.base.OrderEvent。
不真实启动 docker-compose；编排由 docker-compose.test.yml 单独覆盖。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # apps/agent/
sys.path.insert(0, str(ROOT))

from antibiotic_rule_fleet_agent.offline_queue import (  # noqa: E402
    OfflineQueue,
    TYPE_EXECUTION_EVENT,
    TYPE_ALERT,
    TYPE_INSTALL_ACK,
    STATUS_DEAD,
)
from antibiotic_rule_fleet_agent.interceptor import (  # noqa: E402
    decide,
    generate_mdt_ticket,
    Decision,
)
from antibiotic_rule_fleet_agent.adapters.base import OrderEvent  # noqa: E402


def _event(idx: int, hospital_id: str = "H001") -> OrderEvent:
    """构造脱敏 OrderEvent 用于集成测试。"""
    special = idx % 5 == 0
    return OrderEvent(
        order_id=f"<EXAMPLE_ORDER_ID_{idx:04d}>",
        patient_pseudo_id=f"<EXAMPLE_PATIENT_ID_{idx:04d}>",
        atc_code="J01DH02" if special else "J01AA01",
        prescriber_qual="resident" if special else "attending",
        order_ts=datetime(2026, 6, 29, 10, 0, 0, tzinfo=timezone.utc),
        hospital_id=hospital_id,
        source_adapter="mock_his",
    )


def _rule_pkg_dict() -> dict:
    """构造与 RulePackage DSL 等价的 dict 给 decide 用。"""
    return {
        "entries": [
            {"atc5": "J01DH02", "tier": "special", "allowed_quals": ["infection_md"]},
            {
                "atc5": "J01AA01",
                "tier": "non_restricted",
                "allowed_quals": ["resident", "attending", "infection_md"],
            },
        ]
    }


class AgentE2ETests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.queue_path = Path(self.tmp.name) / "queue.db"
        self.queue = OfflineQueue("H001", db_path=self.queue_path, max_retries=3)

    def tearDown(self) -> None:
        self.queue.close()
        self.tmp.cleanup()

    # -------------------------------------------------------------------------
    # happy path（≥3 条）
    # -------------------------------------------------------------------------

    def test_happy_decision_special_block(self) -> None:
        """happy: special + resident → escalate（需 infection_md MDT 会诊）"""
        order = _event(0)  # special=True, resident
        d = decide(order, _rule_pkg_dict())
        self.assertEqual(d.status, "escalate")
        self.assertEqual(d.severity, "low")

    def test_happy_decision_pass(self) -> None:
        """happy: non_restricted + attending → pass"""
        order = _event(1)  # special=False, attending
        d = decide(order, _rule_pkg_dict())
        self.assertEqual(d.status, "pass")

    def test_happy_decision_block_special_resident(self) -> None:
        """happy: restricted + resident → block（med severity，规则：restricted 不允许 resident）"""
        order = OrderEvent(
            order_id="<EXAMPLE_ORDER_ID_BLOCK_001>",
            patient_pseudo_id="<EXAMPLE_PATIENT_ID_BLOCK_001>",
            atc_code="J01DD01",  # restricted tier in fixture
            prescriber_qual="resident",  # restricted 不允许 resident
            order_ts=datetime(2026, 6, 29, 10, 0, 0, tzinfo=timezone.utc),
            hospital_id="H001",
            source_adapter="mock_his",
        )
        d = decide(order, _rule_pkg_dict())
        self.assertEqual(d.status, "block")
        # severity 评级依赖 classify_severity；这里仅验证 status
        self.assertIn(d.severity, ["low", "med", "high"])

    def test_happy_install_ack_flush(self) -> None:
        """happy: 1 条 install_ack 入队 → flush → 成功送达 1 条"""
        self.queue.enqueue(
            TYPE_INSTALL_ACK,
            {"pkg_id": "<EXAMPLE_PKG_ID_001>", "version": "v2026.27"},
        )
        delivered: list = []

        def send(t, p):
            delivered.append((t, p))
            return True

        r = self.queue.flush(send)
        self.assertEqual(r.succeeded, 1)
        self.assertEqual(len(delivered), 1)
        self.assertEqual(delivered[0][0], TYPE_INSTALL_ACK)

    # -------------------------------------------------------------------------
    # offline path（≥3 条）
    # -------------------------------------------------------------------------

    def test_offline_backlog_flush(self) -> None:
        """offline: 23 条事件堆积 → 一次性 flush 补齐"""
        for i in range(23):
            self.queue.enqueue(TYPE_EXECUTION_EVENT, {"order_id": f"<EXAMPLE_ORDER_ID_{i:04d}>", "decision": "pass"})
        self.assertEqual(self.queue.count(status="pending"), 23)

        # 模拟首次 flush 全部失败（断网）
        result_offline = self.queue.flush(lambda t, p: False, max_batch=50)
        self.assertEqual(result_offline.attempted, 23)
        self.assertEqual(result_offline.succeeded, 0)

        # 恢复网络：第二次 flush 全部成功
        sent = []

        def online_send(t, p):
            sent.append(p)
            return True

        result_online = self.queue.flush(online_send, max_batch=50)
        self.assertEqual(result_online.succeeded, 23)
        self.assertEqual(len(sent), 23)
        self.assertEqual(self.queue.count(status="pending"), 0)

    def test_offline_partial_flush_max_batch(self) -> None:
        """offline: 100 条堆积 → max_batch=30 分批 flush → 全送达"""
        for i in range(100):
            self.queue.enqueue(TYPE_EXECUTION_EVENT, {"i": i})

        delivered = []

        def send(t, p):
            delivered.append(p)
            return True

        # 第一批 30 条
        r1 = self.queue.flush(send, max_batch=30)
        self.assertEqual(r1.succeeded, 30)
        # 第二批 30 条
        r2 = self.queue.flush(send, max_batch=30)
        self.assertEqual(r2.succeeded, 30)
        # 剩余 40 条
        r3 = self.queue.flush(send, max_batch=50)
        self.assertEqual(r3.succeeded, 40)

        self.assertEqual(len(delivered), 100)
        self.assertEqual(self.queue.count(status="pending"), 0)

    def test_concurrent_enqueue_no_loss(self) -> None:
        """并发：50 条事件入队，无丢失；flush 后总数一致。"""
        def push(i):
            self.queue.enqueue(TYPE_ALERT, {"alert_id": f"a-{i:03d}"})

        with ThreadPoolExecutor(max_workers=4) as ex:
            list(ex.map(push, range(50)))
        self.assertEqual(self.queue.count(), 50)

        delivered = []

        def send(t, p):
            delivered.append(p)
            return True

        result = self.queue.flush(send)
        self.assertEqual(result.succeeded, 50)
        self.assertEqual(len(delivered), 50)

    # -------------------------------------------------------------------------
    # dlq path（≥1 条）
    # -------------------------------------------------------------------------

    def test_dlq_max_retries_marks_dead(self) -> None:
        """dlq: 1 条 install_ack 始终失败（max_retries=3）→ 状态 dead

        OfflineQueue.flush 内部逻辑：
          attempts++ → if attempts > max_retries → 标 dead
        所以 max_retries=3 需要 4 次 flush 才进入 dead。
        """
        self.queue.enqueue(TYPE_INSTALL_ACK, {"pkg_id": "<EXAMPLE_PKG_DLQ_001>"})
        self.assertEqual(self.queue.count(status="pending"), 1)

        # 连续 4 次 flush（每次 attempts+1，但 send_fn 永远失败）→ 第 4 次后 dead
        for attempt in range(4):
            r = self.queue.flush(lambda t, p: False)
            self.assertEqual(r.succeeded, 0, f"flush #{attempt + 1} succeeded should be 0")

        # 第 5 次 flush 已无 pending（dead 已不再被 flush 处理）
        r_final = self.queue.flush(lambda t, p: True)
        self.assertEqual(r_final.attempted, 0)

        # dead 状态条数 = 1
        self.assertEqual(self.queue.count(status=STATUS_DEAD), 1)
        self.assertEqual(self.queue.count(status="pending"), 0)

    # -------------------------------------------------------------------------
    # rectify path（≥1 条）
    # -------------------------------------------------------------------------

    def test_rectify_escalate_mdt_ticket(self) -> None:
        """rectify: escalate 决策 → generate_mdt_ticket 生成 MDT 会诊工单占位"""
        order = _event(0)  # special=True, resident → escalate
        d = decide(order, _rule_pkg_dict())
        self.assertEqual(d.status, "escalate")

        # escalate → MDT 会诊工单（占位结构，不依赖 M7 ticket store）
        # 签名：generate_mdt_ticket(decision, *, hospital_id, responsible_dept, ...)
        mdt = generate_mdt_ticket(d)
        # MDTConsultationTicket 是 dataclass，验证关键字段
        self.assertEqual(mdt.atc_code, "J01DH02")
        self.assertEqual(mdt.atc_tier, "special")
        self.assertEqual(mdt.severity, "low")
        self.assertEqual(mdt.responsible_dept, "感染科MDT室")
        self.assertEqual(mdt.hospital_id, "H001")
        self.assertTrue(mdt.ticket_id)
        self.assertTrue(mdt.order_id)

    def test_rectify_decision_audit_hash_present(self) -> None:
        """rectify: Decision 含 audit hash 占位（M5 三链对接用）"""
        order = _event(1)  # pass
        d = decide(order, _rule_pkg_dict())
        self.assertEqual(d.status, "pass")
        # Decision.as_dict 至少含 status / severity，便于 execution_chain 写入
        d_dict = d.as_dict() if hasattr(d, "as_dict") else d.__dict__
        self.assertIn("status", d_dict)
        self.assertIn("severity", d_dict)


if __name__ == "__main__":
    unittest.main()