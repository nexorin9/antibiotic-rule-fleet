"""Adapter 死信队列测试套件（Task #8 · M3）。

覆盖维度：
1. 解析失败入队（enqueue + enqueue_from_exception）
2. 失败率滑动窗口与告警（failure_rate_snapshot + alert_publisher）
3. 失败原因分类（AdapterParseError / AdapterFetchError / ValueError / 其它）
4. 单条与批量 replay（含 success / failure / not-found / callback 异常）
5. 列表 / 计数 / 分类统计 / 导出 / purge
6. 端到端：HL7 / FHIR / SQL / Mock 各自 catch 块触发 DLQ 写入
7. CLI 子命令（list / replay / export / purge）+ --json 输出
8. 审计 hash 一致性 + 反拟真纪律
"""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import List

import pytest

# 让 `antibiotic_rule_fleet_agent` 包可导入
TEST_FILE = Path(__file__).resolve()
AGENT_ROOT = TEST_FILE.parents[1]            # apps/agent
REPO_ROOT = TEST_FILE.parents[2]             # antibiotic-rule-fleet
for p in (str(REPO_ROOT), str(AGENT_ROOT)):
    if p not in sys.path:
        sys.path.insert(0, p)

from antibiotic_rule_fleet_agent.adapter_dlq import (  # noqa: E402
    ALL_REASONS,
    AdapterDLQ,
    DLQEntry,
    REASON_FETCH_ERROR,
    REASON_PARSE_ERROR,
    REASON_SCHEMA_ERROR,
    REASON_UNKNOWN,
    make_default_alert_publisher,
)
from antibiotic_rule_fleet_agent.adapters.errors import (  # noqa: E402
    AdapterFetchError,
    AdapterParseError,
)
from antibiotic_rule_fleet_agent.adapters.hl7_v2 import HL7v2Adapter  # noqa: E402
from antibiotic_rule_fleet_agent.adapters.fhir_r4 import FHIRR4Adapter  # noqa: E402
from antibiotic_rule_fleet_agent.adapters.sql_view import SQLViewAdapter  # noqa: E402
from antibiotic_rule_fleet_agent.adapters.mock_his import MockHISAdapter  # noqa: E402
from antibiotic_rule_fleet_agent.adapters.base import AlertPayload  # noqa: E402


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def tmp_db_path(tmp_path: Path) -> Path:
    return tmp_path / "dlq.sqlite"


@pytest.fixture
def dlq(tmp_db_path: Path) -> AdapterDLQ:
    captured: List[dict] = []
    return AdapterDLQ(
        hospital_id="<H_TEST_001>",
        adapter_type="hl7_v2",
        db_path=tmp_db_path,
        window_size=10,
        failure_rate_threshold=0.5,
        alert_publisher=lambda payload: captured.append(payload),
    ), captured


@pytest.fixture
def dlq_simple(tmp_db_path: Path) -> AdapterDLQ:
    return AdapterDLQ(
        hospital_id="<H_TEST_002>",
        adapter_type="fhir_r4",
        db_path=tmp_db_path,
        window_size=5,
        failure_rate_threshold=0.4,
        alert_publisher=None,
    )


# ---------------------------------------------------------------------------
# 1) 基础写入 / 读取
# ---------------------------------------------------------------------------


def test_enqueue_records_persisted(dlq):
    queue, _captured = dlq
    raw = "MSH|^~\\&|HIS|HOSP|EMR|CTR|20260629120000||ORM^O01|MSG00001|P|2.5\r"
    new_id = queue.enqueue(
        raw=raw,
        reason=REASON_PARSE_ERROR,
        error_message="RXE 段缺失",
        segment="RXE",
        field="RXE.2",
    )
    assert new_id >= 1
    entries = queue.list_entries()
    assert len(entries) == 1
    e = entries[0]
    assert e.id == new_id
    assert e.hospital_id == "<H_TEST_001>"
    assert e.adapter_type == "hl7_v2"
    assert e.reason == REASON_PARSE_ERROR
    assert e.segment == "RXE"
    assert e.field == "RXE.2"
    assert e.raw.startswith("MSH|")
    assert e.audit_hash  # 非空
    assert e.raw_size == len(raw.encode("utf-8"))


def test_enqueue_from_exception_classifies_reason(dlq):
    queue, _ = dlq
    # AdapterParseError → parse_error
    pe = AdapterParseError("atc 非法", adapter_type="hl7_v2", segment="RXE", field="RXE.2")
    id1 = queue.enqueue_from_exception("raw-1", pe)
    # AdapterFetchError → fetch_error
    fe = AdapterFetchError("连接超时", adapter_type="hl7_v2", retriable=True)
    id2 = queue.enqueue_from_exception("raw-2", fe)
    # ValueError → schema_error
    ve = ValueError("类型非法")
    id3 = queue.enqueue_from_exception("raw-3", ve)
    # RuntimeError → unknown
    re_exc = RuntimeError("未知异常")
    id4 = queue.enqueue_from_exception("raw-4", re_exc)
    by_reason = queue.stats_by_reason()
    assert by_reason == {
        REASON_PARSE_ERROR: 1,
        REASON_FETCH_ERROR: 1,
        REASON_SCHEMA_ERROR: 1,
        REASON_UNKNOWN: 1,
    }
    assert all([id1, id2, id3, id4])
    # list_entries 全部拉取
    assert queue.count() == 4


def test_unknown_reason_rejected(dlq):
    queue, _ = dlq
    with pytest.raises(ValueError, match="未知 reason"):
        queue.enqueue(raw="x", reason="not-a-reason", error_message="x")


def test_raw_truncation(tmp_db_path: Path):
    queue = AdapterDLQ(
        hospital_id="<H_TRUNC>",
        adapter_type="hl7_v2",
        db_path=tmp_db_path,
        window_size=10,
        failure_rate_threshold=0.5,
        raw_truncate_bytes=128,
    )
    huge = "X" * 5000
    queue.enqueue(raw=huge, reason=REASON_PARSE_ERROR, error_message="too long")
    entries = queue.list_entries()
    assert len(entries[0].raw) <= 128
    # raw_size 仍是完整字节数
    assert entries[0].raw_size == 5000


# ---------------------------------------------------------------------------
# 2) 失败率滑动窗口 + 告警
# ---------------------------------------------------------------------------


def test_failure_rate_alert_triggered_once(dlq):
    queue, captured = dlq
    # 窗口大小 10，阈值 0.5 → 失败 ≥ 6 触发
    # 7 失败 + 3 成功
    for i in range(7):
        queue.enqueue(
            raw=f"raw-{i}",
            reason=REASON_PARSE_ERROR,
            error_message=f"err-{i}",
        )
    for i in range(3):
        queue.record_success()
    snap = queue.failure_rate_snapshot()
    assert snap.total == 10
    assert snap.failed == 7
    assert snap.threshold_exceeded is True
    # 告警发布过 1 次
    assert len(captured) == 1
    payload = captured[0]
    assert payload["hospital_id"] == "<H_TEST_001>"
    assert payload["recovering"] is False
    # 重复失败不会重复告警
    queue.enqueue(raw="raw-x", reason=REASON_PARSE_ERROR, error_message="x")
    assert len(captured) == 1


def test_failure_rate_recovery_emits_recovery_alert(dlq):
    queue, captured = dlq
    # window=10, threshold=0.5：填满窗口前不会触发（按设计）
    # 先填满窗口且失败率 > 0.5 触发：7 失败 + 3 成功 = 10 事件，rate=0.7
    for i in range(7):
        queue.enqueue(raw=f"raw-{i}", reason=REASON_PARSE_ERROR, error_message="e")
    for i in range(3):
        queue.record_success()
    assert len(captured) == 1
    assert captured[-1]["recovering"] is False
    # 再来 8 次成功 → 窗口后 10 个事件 = 0 失败，rate=0.0 < 0.5 恢复
    for i in range(8):
        queue.record_success()
    snap = queue.failure_rate_snapshot()
    assert snap.threshold_exceeded is False
    # 恢复时也发布一条 recovering=true
    assert len(captured) == 2
    assert captured[-1]["recovering"] is True


def test_failure_rate_below_window_size_does_not_alert(dlq):
    queue, captured = dlq
    # 仅 3 失败 + 1 成功（窗口未填满，threshold 不会被判定）
    for i in range(3):
        queue.enqueue(raw=f"r{i}", reason=REASON_PARSE_ERROR, error_message="e")
    queue.record_success()
    snap = queue.failure_rate_snapshot()
    assert snap.threshold_exceeded is False
    assert len(captured) == 0


def test_alert_publisher_exception_does_not_break_flow(tmp_db_path: Path):
    def bad_publisher(_p):
        raise RuntimeError("publisher boom")

    queue = AdapterDLQ(
        hospital_id="<H_PUB>",
        adapter_type="hl7_v2",
        db_path=tmp_db_path,
        window_size=5,
        failure_rate_threshold=0.5,
        alert_publisher=bad_publisher,
    )
    # 4 失败 + 1 成功 → 阈值触发；publisher 抛错不应影响主流程
    for i in range(4):
        queue.enqueue(raw=f"r{i}", reason=REASON_PARSE_ERROR, error_message="e")
    queue.record_success()
    # 仍然能继续写入
    queue.enqueue(raw="ok", reason=REASON_PARSE_ERROR, error_message="e")
    assert queue.count() == 5


# ---------------------------------------------------------------------------
# 3) 列表 / 计数 / 分类 / 导出
# ---------------------------------------------------------------------------


def test_list_filter_by_reason_and_pagination(dlq):
    queue, _ = dlq
    for i in range(3):
        queue.enqueue(
            raw=f"p{i}",
            reason=REASON_PARSE_ERROR,
            error_message="e",
        )
    for i in range(2):
        queue.enqueue(
            raw=f"f{i}",
            reason=REASON_FETCH_ERROR,
            error_message="e",
        )
    assert queue.count() == 5
    assert queue.count(reason=REASON_PARSE_ERROR) == 3
    assert queue.count(reason=REASON_FETCH_ERROR) == 2
    page = queue.list_entries(reason=REASON_PARSE_ERROR, limit=2, offset=0)
    assert len(page) == 2
    page2 = queue.list_entries(reason=REASON_PARSE_ERROR, limit=2, offset=2)
    assert len(page2) == 1


def test_export_jsonl_and_purge(dlq, tmp_path: Path):
    queue, _ = dlq
    for i in range(3):
        queue.enqueue(raw=f"r{i}", reason=REASON_PARSE_ERROR, error_message="e")
    out_path = tmp_path / "export.jsonl"
    n = queue.export_jsonl(out_path, reason=REASON_PARSE_ERROR)
    assert n == 3
    lines = out_path.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 3
    row = json.loads(lines[0])
    assert row["reason"] == REASON_PARSE_ERROR
    assert "audit_hash" in row
    # purge by reason
    deleted = queue.purge(reason=REASON_PARSE_ERROR)
    assert deleted == 3
    assert queue.count() == 0


# ---------------------------------------------------------------------------
# 4) Replay：单条 + 批量
# ---------------------------------------------------------------------------


def test_replay_single_success_removes_entry(dlq):
    queue, _ = dlq
    from antibiotic_rule_fleet_agent.adapters.base import OrderEvent
    eid = queue.enqueue(
        raw="synth-msg",
        reason=REASON_PARSE_ERROR,
        error_message="x",
    )

    def replay_fn(raw: str, reason: str):
        # 简单模拟：成功恢复 1 条
        return [OrderEvent(
            order_id="ORD-REPLAY-1",
            patient_pseudo_id="<PAT>",
            atc_code="J01DB01",
            prescriber_qual="attending",
            order_ts=datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc),
            hospital_id="<H>",
        )]

    res = queue.replay(eid, replay_fn)
    assert res.ok is True
    assert len(res.recovered) == 1
    # entry 被删
    assert queue.count() == 0


def test_replay_single_failure_increments_retry(dlq):
    queue, _ = dlq
    eid = queue.enqueue(raw="x", reason=REASON_PARSE_ERROR, error_message="x")
    # 返回空 → 失败
    res = queue.replay(eid, lambda r, s: [])
    assert res.ok is False
    assert "返回空" in (res.error or "")
    entries = queue.list_entries()
    assert len(entries) == 1
    assert entries[0].retry_count == 1
    assert entries[0].last_retry_ts is not None


def test_replay_single_exception_increments_retry(dlq):
    queue, _ = dlq
    eid = queue.enqueue(raw="x", reason=REASON_PARSE_ERROR, error_message="x")

    def boom(raw: str, reason: str):
        raise AdapterParseError("replay 失败", adapter_type="hl7_v2")

    res = queue.replay(eid, boom)
    assert res.ok is False
    assert "replay 失败" in (res.error or "")
    assert queue.list_entries()[0].retry_count == 1


def test_replay_not_found(dlq):
    queue, _ = dlq
    res = queue.replay(99999, lambda r, s: [])
    assert res.ok is False
    assert "not found" in (res.error or "")


def test_replay_batch(dlq):
    queue, _ = dlq
    from antibiotic_rule_fleet_agent.adapters.base import OrderEvent
    for i in range(4):
        queue.enqueue(
            raw=f"r{i}",
            reason=REASON_PARSE_ERROR,
            error_message="x",
        )
    # 混合：1-3 成功，4 失败
    counter = {"n": 0}

    def replay_fn(raw: str, reason: str):
        counter["n"] += 1
        if counter["n"] == 4:
            return []
        return [OrderEvent(
            order_id=f"O{counter['n']}",
            patient_pseudo_id="<P>",
            atc_code="J01DB01",
            prescriber_qual="attending",
            order_ts=datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc),
            hospital_id="<H>",
        )]

    res = queue.replay_all(replay_fn, reason=REASON_PARSE_ERROR, limit=10)
    assert res.attempted == 4
    assert res.ok == 3
    assert res.failed == 1
    assert res.recovered_events == 3
    # 剩余 1 条
    assert queue.count() == 1


# ---------------------------------------------------------------------------
# 5) Adapter 集成：catch 块触发 DLQ
# ---------------------------------------------------------------------------


def test_hl7_parse_failure_writes_dlq(tmp_db_path: Path):
    queue = AdapterDLQ(
        hospital_id="<H_HL7>",
        adapter_type="hl7_v2",
        db_path=tmp_db_path,
        window_size=10,
        failure_rate_threshold=0.99,
    )
    captured = []
    queue.alert_publisher = lambda p: captured.append(p)
    adapter = HL7v2Adapter(
        "<H_HL7>",
        on_parse_failure=lambda raw, exc: queue.enqueue_from_exception(raw, exc),
    )
    # 注入坏消息：atc_code 缺失（ORC 段无 order_id）
    bad_msg = (
        "MSH|^~\\&|HIS|HOSP|EMR|CTR|20260629120000||ORM^O01|MSG00001|P|2.5\r"
        "PID|1||<PAT_001>^^^MR||DOE^JOHN||19800101|M\r"
        # ORC 段 order_id 缺失 → _parse_message 必抛
        "ORC|SC|||||1^once^^^20260629120000|||||||||<UNK>\r"
    )
    adapter.load_messages([bad_msg])
    batch = adapter.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc))
    # 解析失败 → batch.events 空
    assert batch.events == []
    # DLQ 写入 1 条
    assert queue.count() == 1
    e = queue.list_entries()[0]
    assert e.reason == REASON_PARSE_ERROR


def test_hl7_file_source_fetch_failure_writes_dlq(tmp_path: Path, tmp_db_path: Path):
    queue = AdapterDLQ(
        hospital_id="<H_HL7F>",
        adapter_type="hl7_v2",
        db_path=tmp_db_path,
        window_size=10,
        failure_rate_threshold=0.99,
    )
    from antibiotic_rule_fleet_agent.adapters.hl7_v2 import HL7v2Config

    cfg = HL7v2Config(source="file", file_dir=str(tmp_path / "not-exists"))
    adapter = HL7v2Adapter(
        "<H_HL7F>",
        config=cfg,
        on_fetch_failure=lambda raw, exc: queue.enqueue_from_exception(raw, exc),
    )
    from antibiotic_rule_fleet_agent.adapters.errors import AdapterFetchError
    with pytest.raises(AdapterFetchError):
        adapter.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc))
    assert queue.count() == 1
    assert queue.list_entries()[0].reason == REASON_FETCH_ERROR


def test_fhir_parse_failure_writes_dlq(tmp_db_path: Path):
    queue = AdapterDLQ(
        hospital_id="<H_FHIR>",
        adapter_type="fhir_r4",
        db_path=tmp_db_path,
        window_size=10,
        failure_rate_threshold=0.99,
    )
    adapter = FHIRR4Adapter(
        "<H_FHIR>",
        on_parse_failure=lambda raw, exc: queue.enqueue_from_exception(raw, exc),
    )
    bad_bundle = {
        "resourceType": "Bundle",
        "type": "searchset",
        "entry": [
            {
                "resource": {
                    "resourceType": "MedicationRequest",
                    # 缺 id、subject、medication、requester、authoredOn → 解析必失败
                }
            }
        ],
    }
    adapter.load_bundle(bad_bundle)
    batch = adapter.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc))
    assert batch.events == []
    assert queue.count() == 1
    assert queue.list_entries()[0].reason == REASON_PARSE_ERROR


def test_sql_parse_failure_writes_dlq(tmp_db_path: Path):
    queue = AdapterDLQ(
        hospital_id="<H_SQL>",
        adapter_type="sql_view",
        db_path=tmp_db_path,
        window_size=10,
        failure_rate_threshold=0.99,
    )
    adapter = SQLViewAdapter(
        "<H_SQL>",
        on_parse_failure=lambda raw, exc: queue.enqueue_from_exception(raw, exc),
    )
    # atc_code 非法 → _row_to_event 必失败
    bad_rows = [{
        "order_id": "O1",
        "patient_pseudo_id": "<P>",
        "atc_code": "not-an-atc",
        "prescriber_qual": "attending",
        "order_ts": datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc),
    }]
    adapter.load_memory_rows(bad_rows)
    batch = adapter.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc))
    assert batch.events == []
    assert queue.count() == 1


def test_mock_his_parse_failure_writes_dlq(tmp_db_path: Path):
    queue = AdapterDLQ(
        hospital_id="<H_MOCK>",
        adapter_type="mock_his",
        db_path=tmp_db_path,
        window_size=10,
        failure_rate_threshold=0.99,
    )
    adapter = MockHISAdapter(
        "<H_MOCK>",
        on_parse_failure=lambda raw, exc: queue.enqueue_from_exception(raw, exc),
    )
    # 提供合法 order_ts 以便进入解析阶段；atc_code 非法触发 AdapterParseError
    bad_events = [{
        "order_id": "O1",
        "patient_pseudo_id": "<P>",
        "atc_code": "not-an-atc",
        "prescriber_qual": "attending",
        "order_ts": "2026-06-29T12:00:00Z",
    }]
    adapter.load_events(bad_events)
    batch = adapter.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc))
    assert batch.events == []
    assert queue.count() == 1


# ---------------------------------------------------------------------------
# 6) CLI 子命令
# ---------------------------------------------------------------------------


def _run_cli(*args: str, env_extra: dict = None, cwd: str = None) -> subprocess.CompletedProcess:
    """调起 antibiotic-rule-fleet CLI 子进程（python -m）。"""
    env = os.environ.copy()
    env["ARF_DLQ_ALERT_CHANNEL"] = "noop"
    if env_extra:
        env.update(env_extra)
    cmd = [sys.executable, "-m", "antibiotic_rule_fleet_agent.cli", *args]
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        env=env,
        cwd=cwd or str(AGENT_ROOT),
    )


def test_cli_dlq_list_json(tmp_path: Path):
    db_path = tmp_path / "cli_dlq.sqlite"
    # 注入 2 条
    q = AdapterDLQ(
        hospital_id="<H_CLI>",
        adapter_type="hl7_v2",
        db_path=db_path,
    )
    q.enqueue(raw="a", reason=REASON_PARSE_ERROR, error_message="e1")
    q.enqueue(raw="b", reason=REASON_FETCH_ERROR, error_message="e2")
    res = _run_cli(
        "--hospital-id", "<H_CLI>",
        "--db-path", str(db_path),
        "--json",
        "dlq",
        "--limit", "10",
        "list",
    )
    assert res.returncode == 0, res.stderr
    payload = json.loads(res.stdout)
    assert payload["hospital_id"] == "<H_CLI>"
    assert payload["count_total"] == 2
    assert payload["count_by_reason"][REASON_PARSE_ERROR] == 1
    assert payload["count_by_reason"][REASON_FETCH_ERROR] == 1
    assert len(payload["entries"]) == 2


def test_cli_dlq_replay_single_success(tmp_path: Path):
    db_path = tmp_path / "cli_replay.sqlite"
    q = AdapterDLQ(
        hospital_id="<H_REPLAY>",
        adapter_type="hl7_v2",
        db_path=db_path,
    )
    eid = q.enqueue(raw="raw", reason=REASON_PARSE_ERROR, error_message="e")
    # 用 --replay-module 注入一个成功的回调
    import textwrap
    helper = tmp_path / "replay_helper.py"
    helper.write_text(
        textwrap.dedent(
            """
            from datetime import datetime, timezone
            from antibiotic_rule_fleet_agent.adapters.base import OrderEvent
            def replay(raw, reason):
                return [OrderEvent(
                    order_id='O-CLI-1',
                    patient_pseudo_id='<P>',
                    atc_code='J01DB01',
                    prescriber_qual='attending',
                    order_ts=datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc),
                    hospital_id='<H>',
                )]
            """
        ).strip(),
        encoding="utf-8",
    )
    # 通过 PYTHONPATH 注入模块路径，使 subprocess 能 import antibiotic_rule_fleet_agent
    res = _run_cli(
        "--hospital-id", "<H_REPLAY>",
        "--db-path", str(db_path),
        "--json",
        "dlq",
        "--entry-id", str(eid),
        "--replay-module", f"{helper.name}:replay",
        "replay",
        env_extra={"PYTHONPATH": f"{AGENT_ROOT}{os.pathsep}{tmp_path}"},
        cwd=str(tmp_path),
    )
    assert res.returncode == 0, res.stderr
    payload = json.loads(res.stdout)
    assert payload["mode"] == "single"
    assert payload["result"]["ok"] is True


def test_cli_dlq_export_and_purge(tmp_path: Path):
    db_path = tmp_path / "cli_export.sqlite"
    q = AdapterDLQ(
        hospital_id="<H_EXP>",
        adapter_type="hl7_v2",
        db_path=db_path,
    )
    q.enqueue(raw="x", reason=REASON_PARSE_ERROR, error_message="e")
    out = tmp_path / "export.jsonl"
    res = _run_cli(
        "--hospital-id", "<H_EXP>",
        "--db-path", str(db_path),
        "--json",
        "dlq",
        "--out", str(out),
        "export",
    )
    assert res.returncode == 0, res.stderr
    assert out.exists()
    # purge
    res2 = _run_cli(
        "--hospital-id", "<H_EXP>",
        "--db-path", str(db_path),
        "--json",
        "dlq",
        "purge",
    )
    assert res2.returncode == 0, res2.stderr
    p = json.loads(res2.stdout)
    assert p["deleted"] == 1


# ---------------------------------------------------------------------------
# 7) 审计 hash 一致性 + 反拟真
# ---------------------------------------------------------------------------


def test_audit_hash_stable(dlq):
    queue, _ = dlq
    # 同 raw + reason + ts → 同 hash
    from antibiotic_rule_fleet_agent.adapter_dlq import _audit_hash
    h1 = _audit_hash("payload-X", REASON_PARSE_ERROR, "2026-06-29T12:00:00Z")
    h2 = _audit_hash("payload-X", REASON_PARSE_ERROR, "2026-06-29T12:00:00Z")
    assert h1 == h2
    # reason 不同 → hash 不同
    h3 = _audit_hash("payload-X", REASON_FETCH_ERROR, "2026-06-29T12:00:00Z")
    assert h1 != h3
    # ts 不同 → hash 不同
    h4 = _audit_hash("payload-X", REASON_PARSE_ERROR, "2026-06-29T12:00:01Z")
    assert h1 != h4


def test_no_realistic_pii_in_dlq(tmp_path: Path):
    """反拟真纪律：占位 hospital_id / patient_pseudo_id 不应被误替换为真实值。"""
    db_path = tmp_path / "no_pii.sqlite"
    q = AdapterDLQ(
        hospital_id="<H_NO_PII>",
        adapter_type="hl7_v2",
        db_path=db_path,
    )
    q.enqueue(
        raw='MSH|...|...|PATIENT_NAME_NOT_ALLOWED',
        reason=REASON_PARSE_ERROR,
        error_message="x",
    )
    entries = q.list_entries()
    assert entries[0].hospital_id == "<H_NO_PII>"
    # raw 原样保留（截断后）
    assert "PATIENT_NAME_NOT_ALLOWED" in entries[0].raw


# ---------------------------------------------------------------------------
# 8) 默认 publisher 占位
# ---------------------------------------------------------------------------


def test_make_default_alert_publisher(capsys):
    pub = make_default_alert_publisher(channel="stdout")
    pub({"a": 1})
    out = capsys.readouterr().out
    assert "adapter_dlq_alert" in out
    pub_noop = make_default_alert_publisher(channel="noop")
    # noop 不抛错
    pub_noop({"b": 2})
