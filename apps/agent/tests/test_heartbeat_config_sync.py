"""antibiotic-rule-fleet · heartbeat + config_sync 单元测试（Task #27 · M4）

覆盖：
  - 1) HeartbeatLoop.build_payload: 字段完整 + payload_hash 稳定
  - 2) HeartbeatLoop.run_once: dry-run publisher 收到一条；cycle 递增
  - 3) HeartbeatLoop.run_once: rule_version_fn 异常 → 走 <NO_PKG> 兜底
  - 4) HeartbeatLoop.run_once: publisher 抛异常 → published=False + error_code
  - 5) HeartbeatLoop 后台线程 start/stop 生命周期
  - 6) ConfigSync: start 后 inject 一条 member_hospital → state 更新 + 落盘
  - 7) ConfigSync: validator 拒绝 unknown config_type → history 增加失败事件
  - 8) ConfigSync: feature_flag 写入本地 KV + 未知键被忽略（不抛错）
  - 9) ConfigSync: register_callback 在 reload 时被调用
  - 10) ConfigSync: 回调内异常被隔离，不影响其他回调
"""
from __future__ import annotations

import json
import logging
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

from antibiotic_rule_fleet_agent.heartbeat import (
    DEFAULT_INTERVAL_S,
    DryRunPublisher,
    HeartbeatLoop,
    HeartbeatPayload,
    HEARTBEAT_TOPIC_FMT,
)
from antibiotic_rule_fleet_agent.config_sync import (
    AllowAllValidator,
    CONFIG_TYPE_FEATURE_FLAG,
    CONFIG_TYPE_MEMBER_HOSPITAL,
    ConfigSync,
    ConfigSyncError,
    DryRunTransport,
    KNOWN_FEATURE_FLAGS,
    ReloadedConfig,
)


# ---------------------------------------------------------------------------
# HeartbeatLoop
# ---------------------------------------------------------------------------


class _RecordingPublisher:
    def __init__(self) -> None:
        self.received: list[tuple[str, dict]] = []
        self.fail_count: int = 0

    def publish(self, topic, payload):
        if self.fail_count > 0:
            self.fail_count -= 1
            return False
        self.received.append((topic, dict(payload)))
        return True


def _frozen_now(initial: datetime):
    state = {"t": initial}

    def now():
        return state["t"]

    def advance(sec: int) -> None:
        state["t"] = state["t"].replace()  # 触发新对象
        from datetime import timedelta

        state["t"] = state["t"] + timedelta(seconds=sec)

    return now, advance


def test_heartbeat_build_payload_fields_complete():
    pub = _RecordingPublisher()
    loop = HeartbeatLoop(
        agent_id="<TEST_AGENT>",
        hospital_id="<TEST_HOSPITAL>",
        publisher=pub,
        rule_version_fn=lambda: "v2026.27",
        queue_len_fn=lambda: 7,
        last_event_at_fn=lambda: "2026-06-29T10:00:00Z",
        free_disk_mb_fn=lambda: 4096,
    )
    payload = loop.build_payload()
    assert payload.agent_id == "<TEST_AGENT>"
    assert payload.hospital_id == "<TEST_HOSPITAL>"
    assert payload.rule_version == "v2026.27"
    assert payload.queue_len == 7
    assert payload.last_event_at == "2026-06-29T10:00:00Z"
    assert payload.free_disk_mb == 4096
    assert payload.payload_hash.startswith("sha256:")
    # 稳定 hash：同输入应得到同 hash
    again = loop.build_payload()
    assert again.payload_hash == payload.payload_hash


def test_heartbeat_run_once_publishes_to_dry_run():
    pub = DryRunPublisher()
    loop = HeartbeatLoop(
        agent_id="A",
        hospital_id="H",
        publisher=pub,
        rule_version_fn=lambda: "v1",
        queue_len_fn=lambda: 0,
        free_disk_mb_fn=lambda: 100,
    )
    tick = loop.run_once()
    assert tick.published is True
    assert tick.error_code is None
    assert len(pub.published) == 1
    topic, payload = pub.published[0]
    assert topic == HEARTBEAT_TOPIC_FMT.format(hospital_id="H")
    assert payload["agent_id"] == "A"
    assert payload["hospital_id"] == "H"
    # cycle 单调递增
    tick2 = loop.run_once()
    assert tick2.cycle == tick.cycle + 1


def test_heartbeat_run_once_handles_rule_version_exception():
    pub = _RecordingPublisher()
    def _bad():
        raise RuntimeError("boom")
    loop = HeartbeatLoop(
        agent_id="A", hospital_id="H", publisher=pub,
        rule_version_fn=_bad,
        queue_len_fn=lambda: 0, free_disk_mb_fn=lambda: 100,
    )
    tick = loop.run_once()
    assert tick.published is True
    # rule_version 兜底为 <NO_PKG>
    assert tick.payload.rule_version == "<NO_PKG>"


def test_heartbeat_run_once_publisher_exception():
    class _BoomPublisher:
        def publish(self, topic, payload):
            raise RuntimeError("network down")
    loop = HeartbeatLoop(
        agent_id="A", hospital_id="H", publisher=_BoomPublisher(),
        rule_version_fn=lambda: "v1", queue_len_fn=lambda: 0,
        free_disk_mb_fn=lambda: 100,
    )
    tick = loop.run_once()
    assert tick.published is False
    assert tick.error_code == "PUBLISH_EXCEPTION"
    assert "network down" in (tick.error_message or "")


def test_heartbeat_publisher_returning_false():
    pub = _RecordingPublisher()
    pub.fail_count = 1
    loop = HeartbeatLoop(
        agent_id="A", hospital_id="H", publisher=pub,
        rule_version_fn=lambda: "v1", queue_len_fn=lambda: 0,
        free_disk_mb_fn=lambda: 100,
    )
    tick = loop.run_once()
    assert tick.published is False
    assert tick.error_code == "PUBLISH_FAILED"


def test_heartbeat_loop_start_stop_lifecycle():
    pub = _RecordingPublisher()
    loop = HeartbeatLoop(
        agent_id="A", hospital_id="H", publisher=pub,
        rule_version_fn=lambda: "v1", queue_len_fn=lambda: 0,
        free_disk_mb_fn=lambda: 100,
        interval_s=0.1,  # 短周期便于快速测试
    )
    loop.start()
    # 给一点时间让后台线程跑 ≥1 个 cycle
    deadline = time.time() + 3.0
    while time.time() < deadline and len(pub.received) == 0:
        time.sleep(0.05)
    assert len(pub.received) >= 1
    snap = loop.snapshot()
    assert snap["running"] is True
    loop.stop(timeout_s=2.0)
    snap = loop.snapshot()
    assert snap["running"] is False


# ---------------------------------------------------------------------------
# ConfigSync
# ---------------------------------------------------------------------------


def test_config_sync_start_subscribes():
    sync = ConfigSync(hospital_id="<TEST_HOSPITAL>")
    ok = sync.start()
    assert ok is True
    snap = sync.snapshot()
    assert snap["subscribed"] is True
    assert snap["topic"].endswith("<TEST_HOSPITAL>")


def test_config_sync_member_hospital_reload(tmp_path: Path):
    sync = ConfigSync(hospital_id="<TEST_HOSPITAL>", data_root=str(tmp_path))
    sync.start()
    transport = sync.transport
    assert isinstance(transport, DryRunTransport)
    payload = {
        "config_id": "cfg-1",
        "config_type": CONFIG_TYPE_MEMBER_HOSPITAL,
        "payload": {
            "adapter_type": "hl7_v2",
            "channel_priority": ["mqtt", "https"],
            "display_name": "<EXAMPLE_HOSPITAL>",
        },
    }
    triggered = transport.inject(sync.topic(), payload)
    assert triggered == 1
    state = sync.state()
    assert state.member_hospital["adapter_type"] == "hl7_v2"
    assert state.member_hospital["channel_priority"] == ["mqtt", "https"]
    # 落盘
    persisted = tmp_path / "config" / "<TEST_HOSPITAL>" / "member_hospitals.json"
    assert persisted.exists()
    loaded = json.loads(persisted.read_text(encoding="utf-8"))
    assert loaded["adapter_type"] == "hl7_v2"
    # history
    hist = sync.history()
    assert len(hist) == 1
    assert hist[0].success is True
    assert hist[0].config_type == CONFIG_TYPE_MEMBER_HOSPITAL


def test_config_sync_unknown_config_type_rejected():
    sync = ConfigSync(hospital_id="<TEST_HOSPITAL>")
    sync.start()
    transport = sync.transport
    assert isinstance(transport, DryRunTransport)
    transport.inject(sync.topic(), {"config_type": "bogus"})
    hist = sync.history()
    assert len(hist) == 1
    assert hist[0].success is False
    assert "UNKNOWN_CONFIG_TYPE" in (hist[0].error_code or "")


def test_config_sync_feature_flag_applies_known_ignores_unknown(tmp_path: Path):
    sync = ConfigSync(hospital_id="<TEST_HOSPITAL>", data_root=str(tmp_path))
    sync.start()
    transport = sync.transport
    assert isinstance(transport, DryRunTransport)
    payload = {
        "config_type": CONFIG_TYPE_FEATURE_FLAG,
        "payload": {
            "enable_ddd_offline_cache": True,
            "enable_satellite_mock": False,
            "unknown_flag_should_be_ignored": True,  # 不在白名单
        },
    }
    transport.inject(sync.topic(), payload)
    state = sync.state()
    assert state.feature_flags["enable_ddd_offline_cache"] is True
    assert state.feature_flags["enable_satellite_mock"] is False
    assert "unknown_flag_should_be_ignored" not in state.feature_flags
    # 落盘
    persisted = tmp_path / "config" / "<TEST_HOSPITAL>" / "feature_flags.json"
    assert persisted.exists()


def test_config_sync_callback_invoked():
    sync = ConfigSync(hospital_id="<TEST_HOSPITAL>")
    received: list[ReloadedConfig] = []
    sync.register_callback(lambda cfg: received.append(cfg))
    sync.start()
    transport = sync.transport
    assert isinstance(transport, DryRunTransport)
    transport.inject(
        sync.topic(),
        {
            "config_type": CONFIG_TYPE_FEATURE_FLAG,
            "payload": {"enable_heartbeat": True},
        },
    )
    assert len(received) == 1
    assert received[0].config_type == CONFIG_TYPE_FEATURE_FLAG


def test_config_sync_callback_exception_isolated():
    sync = ConfigSync(hospital_id="<TEST_HOSPITAL>")
    received: list[ReloadedConfig] = []
    def _bad(cfg):
        raise RuntimeError("callback boom")
    sync.register_callback(_bad)
    sync.register_callback(lambda cfg: received.append(cfg))
    sync.start()
    transport = sync.transport
    assert isinstance(transport, DryRunTransport)
    transport.inject(
        sync.topic(),
        {
            "config_type": CONFIG_TYPE_FEATURE_FLAG,
            "payload": {"enable_heartbeat": True},
        },
    )
    # 第二个回调仍被调用
    assert len(received) == 1
    # history 记录 success（回调异常不影响 apply 结果）
    hist = sync.history()
    assert hist[-1].success is True


def test_config_sync_member_hospital_validation():
    """缺 adapter_type / channel_priority 抛错但不杀线程。"""
    sync = ConfigSync(hospital_id="<TEST_HOSPITAL>")
    sync.start()
    transport = sync.transport
    assert isinstance(transport, DryRunTransport)
    transport.inject(
        sync.topic(),
        {"config_type": CONFIG_TYPE_MEMBER_HOSPITAL, "payload": {}},
    )
    hist = sync.history()
    assert hist[-1].success is False
    assert hist[-1].error_code in {"APPLY_EXCEPTION", "VALIDATION_FAILED"}
