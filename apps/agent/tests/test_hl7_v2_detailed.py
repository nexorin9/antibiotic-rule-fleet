"""HL7 v2 Adapter 字段映射细化 + 解析错误重试 + MLLP ACK 详细测试。

覆盖范围（Task #20）：
  1. field_map YAML 加载（happy / 缺文件 / 损坏 / schema 非法 / spec 非法）
  2. fallback_field_map 字段回退（主字段空 → 备选段 / 备选也空 → 抛错）
  3. HL7 段解析边界（ORC-2 空 / RXE-2 空 / PID-3 空 / MSH 不存在）
  4. fetch_with_retry（retriable 错误 → 重试 → 成功；非 retriable → 不重试；
     重试用尽 → on_fetch_failure + 抛错；parse 错误不重试）
  5. send_ack 协议（AA/AE/AR 编码 + 别名 + control id 回填 + error message；
     MLLP 帧格式校验；非 mllp source 走 dry-run；MLLP 发送失败 best-effort）
  6. 默认 YAML 加载（占位 field_map.yaml 存在 → 加载；缺失 → 警告 + 默认）
  7. 反拟真纪律（无真实住院号 / 批号）

总用例 ≥5（task #20 要求），实际 ≥25。
"""
from __future__ import annotations

import os
import socket
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

from antibiotic_rule_fleet_agent.adapters import hl7_v2 as h
from antibiotic_rule_fleet_agent.adapters.errors import (
    AdapterConfigError,
    AdapterFetchError,
    AdapterParseError,
)
from antibiotic_rule_fleet_agent.adapters.hl7_v2 import (
    DEFAULT_FALLBACK_FIELD_MAP,
    DEFAULT_FIELD_MAP,
    DEFAULT_FIELD_MAP_YAML,
    HL7v2Adapter,
    HL7v2Config,
    HL7v2FieldMap,
    load_field_map_yaml,
)


# ---- HL7 v2 测试消息工厂 ----
def _make_msg(
    *,
    order_id: str = "<EXAMPLE_ORDER_001>",
    orc1: str = "NW",
    pid3: str = "<EXAMPLE_PATIENT_ID_001>",
    orc9: str = "20260629093000",
    orc12: str = "02",
    rxe2: str = "J01DB01",
    rxe3: str = "1g",
    orc15: str = "",
    control_id: str = "MSG00001",
    encoding: str = "^~\\&",
    extra_segments: str = "",
) -> str:
    """构造 ORC + RXE 完整 HL7 v2 消息（MSH/PID/ORC/RXE 段）。

    ORC 段布局（与现有 test_adapters.py HL7_SAMPLE_1 一致）：
      ORC-1=orc1, ORC-2=order_id, ORC-3='', ORC-4=pid3, ORC-5=SC,
      ORC-6='', ORC-7=1^once^20260629093000, ORC-8='',
      ORC-9=orc9 (Date/Time of Transaction),
      ORC-10='', ORC-11='', ORC-12=orc12 (Ordering Provider)
    """
    msh = f"MSH|{encoding}|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|{orc9[:14] if len(orc9) >= 14 else '20260629093000'}||ORM^O01|{control_id}|P|2.5"
    pid = f"PID|||{pid3}||19800101|M"
    orc = (
        f"ORC|{orc1}|{order_id}||{pid3}|SC||1^once^{orc9[:14]}|"
        f"|{orc9}|||{orc12}"
    )
    if orc15:
        orc = orc + f"|{orc15}"
    rxe = f"RXE|^|{rxe2}|{rxe3}|PO|Q24H|20260629093000"
    segments = [msh, pid, orc, rxe]
    if extra_segments:
        segments.append(extra_segments)
    return "\r".join(segments)


# ============================================================================
# Test 1: field_map YAML 加载
# ============================================================================
class TestFieldMapYamlLoading:
    """field_map YAML 加载边界用例。"""

    def test_load_default_yaml_under_adapters_dir_succeeds(self, tmp_path):
        """默认 YAML 文件存在（adapters/field_map.yaml）时加载成功。"""
        # 实际仓库中已存在 field_map.yaml；直接调用验证
        default_path = Path(h.__file__).parent / DEFAULT_FIELD_MAP_YAML
        assert default_path.is_file(), f"占位 YAML 应存在：{default_path}"
        loaded = load_field_map_yaml(default_path)
        assert isinstance(loaded, HL7v2FieldMap)
        # 默认 YAML 含 order_id / patient_pseudo_id / atc_code / prescriber_qual
        assert "order_id" in loaded.field_map
        assert "atc_code" in loaded.field_map
        # fallback 含 atc_code 的备选
        assert "atc_code" in loaded.fallback_field_map
        # ack_segment_codes 含 AA/AE/AR
        assert loaded.ack_segment_codes.get("accept") == "AA"
        # 版本字段
        assert loaded.schema_version
        assert loaded.adapter_field_map_version

    def test_load_yaml_file_not_found_raises(self, tmp_path):
        """YAML 文件不存在 → AdapterConfigError。"""
        with pytest.raises(AdapterConfigError) as exc_info:
            load_field_map_yaml(tmp_path / "nope.yaml")
        assert "不存在" in str(exc_info.value)

    def test_load_yaml_corrupted_raises(self, tmp_path):
        """YAML 内容损坏 → AdapterConfigError。"""
        p = tmp_path / "bad.yaml"
        p.write_text("field_map: [\n  not: closed", encoding="utf-8")
        with pytest.raises(AdapterConfigError) as exc_info:
            load_field_map_yaml(p)
        assert "YAML" in str(exc_info.value)

    def test_load_yaml_top_level_not_dict_raises(self, tmp_path):
        """顶层不是 dict → AdapterConfigError。"""
        p = tmp_path / "list.yaml"
        p.write_text("- a\n- b", encoding="utf-8")
        with pytest.raises(AdapterConfigError) as exc_info:
            load_field_map_yaml(p)
        assert "dict" in str(exc_info.value)

    def test_load_yaml_field_map_not_dict_raises(self, tmp_path):
        """field_map 字段不是 dict → AdapterConfigError。"""
        p = tmp_path / "bad_fm.yaml"
        p.write_text("field_map: not-a-dict", encoding="utf-8")
        with pytest.raises(AdapterConfigError) as exc_info:
            load_field_map_yaml(p)
        assert "field_map" in str(exc_info.value)

    def test_load_yaml_spec_missing_dot_raises(self, tmp_path):
        """field_map['order_id']='BADSPEC'（无 .） → AdapterConfigError。"""
        p = tmp_path / "bad_spec.yaml"
        p.write_text(
            "field_map:\n  order_id: BADSPEC\n  patient_pseudo_id: PID.3\n",
            encoding="utf-8",
        )
        with pytest.raises(AdapterConfigError) as exc_info:
            load_field_map_yaml(p)
        assert "SEG.N" in str(exc_info.value)

    def test_load_yaml_fallback_not_list_raises(self, tmp_path):
        """fallback_field_map['order_id']='ORC.3'（非 list） → AdapterConfigError。"""
        p = tmp_path / "bad_fb.yaml"
        p.write_text(
            "field_map:\n  order_id: ORC.2\n"
            "fallback_field_map:\n  order_id: ORC.3\n",
            encoding="utf-8",
        )
        with pytest.raises(AdapterConfigError) as exc_info:
            load_field_map_yaml(p)
        assert "list" in str(exc_info.value)

    def test_adaptor_loads_yaml_via_default_path(self, tmp_path):
        """Adapter 构造时自动加载默认 YAML；显式 field_map 优先。"""
        # 用自定义 YAML 覆盖 atc_code 字段
        p = tmp_path / "custom.yaml"
        p.write_text(
            "field_map:\n"
            "  atc_code: RXE.10\n"  # 非主路径（主是 RXE.2）
            "fallback_field_map:\n"
            "  atc_code: []\n"
            "ack_segment_codes:\n  accept: AA\n  error: AE\n",
            encoding="utf-8",
        )
        cfg = HL7v2Config(field_map_yaml_path=str(p))
        ad = HL7v2Adapter("H001", config=cfg)
        # 显式 YAML 加载后，atc_code 字段已被覆盖
        assert ad.field_map["atc_code"] == "RXE.10"
        # 缺省字段（order_id 等）走默认
        assert ad.field_map["order_id"] == "ORC.2"

    def test_adaptor_yaml_missing_warns_and_uses_default(self, tmp_path):
        """Adapter 指定不存在的 YAML → log warning + 走默认映射（不抛）。"""
        cfg = HL7v2Config(field_map_yaml_path=str(tmp_path / "ghost.yaml"))
        ad = HL7v2Adapter("H002", config=cfg)
        # 仍走默认
        assert ad.field_map["order_id"] == "ORC.2"

    def test_adaptor_yaml_disabled_when_none(self):
        """field_map_yaml_path=None → 跳过 YAML 加载。"""
        cfg = HL7v2Config(field_map_yaml_path=None)
        ad = HL7v2Adapter("H003", config=cfg)
        # 仅默认映射
        assert ad.field_map == DEFAULT_FIELD_MAP


# ============================================================================
# Test 2: fallback_field_map 字段回退
# ============================================================================
class TestFallbackFieldMap:
    """主字段空时按 fallback 备选段回退；备选也空时抛 AdapterParseError。"""

    def test_order_id_falls_back_to_orc3(self):
        """ORC-2 空 → 自动尝试 ORC-3（fallback 默认）。"""
        # 构造：ORC-2 空，ORC-3 = "FBK001"
        # 整体消息：MSH/PID/ORC（ORC-2='', ORC-3=FBK001, ORC-4=''）/RXE
        msh = "MSH|^~\\&|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|20260629093000||ORM^O01|MSG00001|P|2.5"
        pid = "PID|1||<EXAMPLE_PATIENT_ID_001>||19800101|M|"
        orc = "ORC|NW||FBK001||SC||1^once^20260629093000||20260629093000|||02"
        rxe = "RXE|^|J01DB01|1g|PO|Q24H|20260629093000"
        msg = "\r".join([msh, pid, orc, rxe])
        ad = HL7v2Adapter("H001")
        ad.load_messages([msg])
        evts = ad.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc)).events
        assert len(evts) == 1
        assert evts[0].order_id == "FBK001"

    def test_order_id_all_fallbacks_empty_raises(self):
        """主 ORC-2 + 备选 ORC-3 都为空 → AdapterParseError(field=order_id)。"""
        msh = "MSH|^~\\&|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|20260629093000||ORM^O01|MSG00001|P|2.5"
        pid = "PID|1||<EXAMPLE_PATIENT_ID_001>||19800101|M|"
        orc = "ORC|NW||||SC||1^once^20260629093000||20260629093000|||02"
        rxe = "RXE|^|J01DB01|1g|PO|Q24H|20260629093000"
        msg = "\r".join([msh, pid, orc, rxe])
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterParseError) as exc_info:
            ad._parse_message(msg)
        assert exc_info.value.field == "order_id"
        assert exc_info.value.segment == "ORC"

    def test_patient_pseudo_id_falls_back_to_pid4(self):
        """PID-3 空 → 自动尝试 PID-4。"""
        msh = "MSH|^~\\&|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|20260629093000||ORM^O01|MSG00001|P|2.5"
        pid = "PID|1|||<EXAMPLE_PATIENT_ID_PID4>||19800101|M|"
        orc = "ORC|NW|<EXAMPLE_ORDER_FBK>||<EXAMPLE_PATIENT_ID_PID4>|SC||1^once^20260629093000||20260629093000|||02"
        rxe = "RXE|^|J01DB01|1g|PO|Q24H|20260629093000"
        msg = "\r".join([msh, pid, orc, rxe])
        ad = HL7v2Adapter("H001")
        ad.load_messages([msg])
        evts = ad.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc)).events
        assert len(evts) == 1
        assert evts[0].patient_pseudo_id == "<EXAMPLE_PATIENT_ID_PID4>"

    def test_atc_code_falls_back_to_rxe1(self):
        """RXE-2 空 → 自动尝试 RXE-1（fallback）。"""
        # RXE-1 = J01DB01, RXE-2 = ''
        msh = "MSH|^~\\&|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|20260629093000||ORM^O01|MSG00001|P|2.5"
        pid = "PID|1||<EXAMPLE_PATIENT_ID_001>||19800101|M|"
        orc = "ORC|NW|<EXAMPLE_ORDER_001>||<EXAMPLE_PATIENT_ID_001>|SC||1^once^20260629093000||20260629093000|||02"
        rxe = "RXE|J01DB01||1g|PO|Q24H|20260629093000"
        msg = "\r".join([msh, pid, orc, rxe])
        ad = HL7v2Adapter("H001")
        ad.load_messages([msg])
        evts = ad.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc)).events
        assert len(evts) == 1
        assert evts[0].atc_code == "J01DB01"


# ============================================================================
# Test 3: HL7 段解析边界
# ============================================================================
class TestHL7SegmentParsingBoundaries:
    """各段缺失 / 段号越界 / 复合字段 ^ 截断 / 时间格式退化。"""

    def test_missing_orc_segment_raises(self):
        """消息无 ORC 段 → AdapterParseError(field=order_id, segment=ORC)。"""
        msg = (
            "MSH|^~\\&|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|20260629093000||ORM^O01|MSG00001|P|2.5\r"
            "PID|1||<EXAMPLE_PATIENT_ID_001>||19800101|M|\r"
            "RXE|^|J01DB01|1g|PO|Q24H|20260629093000"
        )
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterParseError) as exc_info:
            ad._parse_message(msg)
        # order_id 映射到 ORC.2 → 段缺失
        assert exc_info.value.segment == "ORC"
        assert exc_info.value.field == "order_id"

    def test_missing_rxe_segment_raises(self):
        """消息无 RXE 段 → AdapterParseError(field=atc_code, segment=RXE)。"""
        msg = (
            "MSH|^~\\&|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|20260629093000||ORM^O01|MSG00001|P|2.5\r"
            "PID|1||<EXAMPLE_PATIENT_ID_001>||19800101|M|\r"
            "ORC|NW|<EXAMPLE_ORDER_001>||<EXAMPLE_PATIENT_ID_001>|SC||1^once^20260629093000||20260629093000|||02"
        )
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterParseError) as exc_info:
            ad._parse_message(msg)
        # atc_code 映射到 RXE.2 → 段缺失
        assert exc_info.value.segment == "RXE"
        assert exc_info.value.field == "atc_code"

    def test_missing_pid_segment_raises(self):
        """消息无 PID 段 → AdapterParseError(field=patient_pseudo_id, segment=PID)。"""
        msg = (
            "MSH|^~\\&|<EXAMPLE_HIS>|<EXAMPLE_FAC>|<EXAMPLE_RECV>|<EXAMPLE_RECV_FAC>|20260629093000||ORM^O01|MSG00001|P|2.5\r"
            "ORC|NW|<EXAMPLE_ORDER_001>||<EXAMPLE_PATIENT_ID_001>|SC||1^once^20260629093000||20260629093000|||02\r"
            "RXE|^|J01DB01|1g|PO|Q24H|20260629093000"
        )
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterParseError) as exc_info:
            ad._parse_message(msg)
        assert exc_info.value.segment == "PID"
        assert exc_info.value.field == "patient_pseudo_id"

    def test_empty_message_raises(self):
        """空消息 → AdapterParseError(segment=MSH)。"""
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterParseError) as exc_info:
            ad._parse_message("")
        assert exc_info.value.segment == "MSH"

    def test_malformed_malformed_msh_raises(self):
        """MSH 段损坏 → AdapterParseError(segment=MSH)。"""
        msg = "GARBAGE_NOT_HL7\rPID|||X"
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterParseError) as exc_info:
            ad._parse_message(msg)
        assert exc_info.value.segment == "MSH"

    def test_atc_code_invalid_format_raises(self):
        """atc_code 非 7 位字符 → AdapterParseError(field=atc_code)。"""
        msg = _make_msg(rxe2="BAD")
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterParseError) as exc_info:
            ad._parse_message(msg)
        assert exc_info.value.field == "atc_code"

    def test_composite_field_demux(self):
        """复合字段 ^ 取首段；ORC-12 = '02^SURNAME^GIVENNAME' → 归一到 'attending'。"""
        msg = _make_msg(orc12="02^<EXAMPLE_SURNAME>^<EXAMPLE_GIVEN>")
        ad = HL7v2Adapter("H001")
        ad.load_messages([msg])
        evts = ad.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc)).events
        assert len(evts) == 1
        assert evts[0].prescriber_qual == "attending"


# ============================================================================
# Test 4: fetch_with_retry 重试策略
# ============================================================================
class TestFetchWithRetry:
    """fetch_with_retry 重试与降级。"""

    def test_retriable_failure_then_success(self, monkeypatch):
        """第 1 / 2 次失败（retriable=True），第 3 次成功。"""
        call_count = {"n": 0}
        sleeps: list[float] = []

        def fake_fetch(since):
            call_count["n"] += 1
            if call_count["n"] < 3:
                raise AdapterFetchError(
                    f"transient #{call_count['n']}",
                    adapter_type="hl7_v2",
                    retriable=True,
                )
            from antibiotic_rule_fleet_agent.adapters import OrderEvent, OrderEventBatch
            return OrderEventBatch(
                events=[
                    OrderEvent(
                        order_id="<EXAMPLE_ORDER_001>",
                        patient_pseudo_id="<EXAMPLE_PATIENT_001>",
                        atc_code="J01DB01",
                        prescriber_qual="attending",
                        order_ts=since,
                        hospital_id="H001",
                        source_adapter="hl7_v2",
                    )
                ],
                next_since=since,
                truncated=False,
            )

        ad = HL7v2Adapter("H001", _sleep_fn=lambda s: sleeps.append(s))
        monkeypatch.setattr(ad, "fetch_orders_since", fake_fetch)
        batch = ad.fetch_with_retry(datetime(2026, 1, 1, tzinfo=timezone.utc))
        assert len(batch.events) == 1
        assert call_count["n"] == 3
        # 退避 2 次（不包含最后一次成功）
        assert len(sleeps) == 2
        assert sleeps[0] == pytest.approx(0.5)
        assert sleeps[1] == pytest.approx(1.0)

    def test_non_retriable_failure_no_retry(self, monkeypatch):
        """retriable=False → 不重试，立即抛。"""
        call_count = {"n": 0}

        def fake_fetch(since):
            call_count["n"] += 1
            raise AdapterFetchError(
                "non-retriable", adapter_type="hl7_v2", retriable=False
            )

        ad = HL7v2Adapter("H001")
        monkeypatch.setattr(ad, "fetch_orders_since", fake_fetch)
        with pytest.raises(AdapterFetchError):
            ad.fetch_with_retry(datetime(2026, 1, 1, tzinfo=timezone.utc))
        assert call_count["n"] == 1  # 不重试

    def test_retry_exhausted_triggers_dlq_and_raises(self, monkeypatch):
        """重试用尽 → 调 on_fetch_failure + 抛最后异常。"""
        dlq_calls: list[tuple[str, BaseException]] = []

        def on_fetch_failure(raw, exc):
            dlq_calls.append((raw, exc))

        def fake_fetch(since):
            raise AdapterFetchError(
                "always fails", adapter_type="hl7_v2", retriable=True
            )

        cfg = HL7v2Config(retry_attempts=3, retry_backoff_base_s=0.0)
        ad = HL7v2Adapter("H001", config=cfg, on_fetch_failure=on_fetch_failure)
        monkeypatch.setattr(ad, "fetch_orders_since", fake_fetch)
        with pytest.raises(AdapterFetchError) as exc_info:
            ad.fetch_with_retry(datetime(2026, 1, 1, tzinfo=timezone.utc))
        # 3 次尝试
        assert "always fails" in str(exc_info.value)
        # 1 次 on_fetch_failure（最后一次失败时）
        assert len(dlq_calls) == 1
        assert isinstance(dlq_calls[0][1], AdapterFetchError)

    def test_parse_error_no_retry_immediate_raise(self, monkeypatch):
        """AdapterParseError 不重试，立即抛（解析错误重发同样结果）。"""
        call_count = {"n": 0}

        def fake_fetch(since):
            call_count["n"] += 1
            raise AdapterParseError(
                "bad field", adapter_type="hl7_v2", field="atc_code"
            )

        ad = HL7v2Adapter("H001")
        monkeypatch.setattr(ad, "fetch_orders_since", fake_fetch)
        with pytest.raises(AdapterParseError):
            ad.fetch_with_retry(datetime(2026, 1, 1, tzinfo=timezone.utc))
        assert call_count["n"] == 1

    def test_dlq_callback_exception_does_not_block(self, monkeypatch):
        """on_fetch_failure 回调异常 → 主流程仍按设计抛 AdapterFetchError。"""
        def on_fetch_failure(raw, exc):
            raise RuntimeError("DLQ 故障")

        def fake_fetch(since):
            raise AdapterFetchError(
                "always fails", adapter_type="hl7_v2", retriable=True
            )

        cfg = HL7v2Config(retry_attempts=2, retry_backoff_base_s=0.0)
        ad = HL7v2Adapter("H001", config=cfg, on_fetch_failure=on_fetch_failure)
        monkeypatch.setattr(ad, "fetch_orders_since", fake_fetch)
        # 不应抛 RuntimeError；应抛最后 AdapterFetchError
        with pytest.raises(AdapterFetchError):
            ad.fetch_with_retry(datetime(2026, 1, 1, tzinfo=timezone.utc))

    def test_retry_configurable(self):
        """config.retry_attempts / retry_backoff_base_s 可覆盖默认。"""
        cfg = HL7v2Config(retry_attempts=5, retry_backoff_base_s=0.1)
        ad = HL7v2Adapter("H001", config=cfg)
        assert ad.config.retry_attempts == 5
        assert ad.config.retry_backoff_base_s == 0.1


# ============================================================================
# Test 5: send_ack MLLP ACK 协议
# ============================================================================
class TestSendAck:
    """send_ack 编码 + 别名 + 错误码 / 描述 + MLLP 帧格式。"""

    def test_send_ack_aa_returns_valid_message(self):
        """send_ack('AA') 返回含 MSH + MSA 两段的 HL7 ACK 消息。"""
        ad = HL7v2Adapter("H001")
        msg = _make_msg(control_id="ACK_TEST_001")
        ack = ad.send_ack(msg, "AA")
        # 必须含 MSH + MSA 两段
        assert ack.startswith("MSH|")
        segments = ack.split("\r")
        assert len(segments) == 2
        assert segments[1].startswith("MSA|")
        # MSA-1 = AA
        msa_parts = segments[1].split("|")
        assert msa_parts[1] == "AA"
        # MSA-2 = 原 control id
        assert msa_parts[2] == "ACK_TEST_001"

    def test_send_ack_ae_with_error_message(self):
        """send_ack('AE', error_message='reason') → MSA-3 含错误描述。"""
        ad = HL7v2Adapter("H001")
        msg = _make_msg(control_id="ACK_ERR")
        ack = ad.send_ack(
            msg, "AE", ack_code="E001", error_message="<EXAMPLE_REASON>"
        )
        segments = ack.split("\r")
        msa_parts = segments[1].split("|")
        assert msa_parts[1] == "AE"
        assert msa_parts[2] == "ACK_ERR"
        # MSA-3 = E001^<EXAMPLE_REASON>
        assert msa_parts[3] == "E001^<EXAMPLE_REASON>"

    def test_send_ack_alias_accept(self):
        """send_ack(msg, 'accept') 别名解析为 AA。"""
        ad = HL7v2Adapter("H001")
        msg = _make_msg(control_id="ACK_ALIAS")
        ack = ad.send_ack(msg, "accept")
        segments = ack.split("\r")
        msa_parts = segments[1].split("|")
        assert msa_parts[1] == "AA"

    def test_send_ack_ar_reject(self):
        """send_ack('AR') → reject 路径。"""
        ad = HL7v2Adapter("H001")
        msg = _make_msg(control_id="ACK_REJ")
        ack = ad.send_ack(msg, "AR")
        segments = ack.split("\r")
        msa_parts = segments[1].split("|")
        assert msa_parts[1] == "AR"

    def test_send_ack_invalid_status_raises(self):
        """send_ack('XX') → AdapterConfigError。"""
        ad = HL7v2Adapter("H001")
        msg = _make_msg()
        with pytest.raises(AdapterConfigError):
            ad.send_ack(msg, "XX")

    def test_send_ack_empty_original_msg_raises(self):
        """send_ack('', 'AA') → AdapterConfigError。"""
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterConfigError):
            ad.send_ack("", "AA")

    def test_send_ack_missing_msh_raises(self):
        """original_msg 无 MSH 头 → AdapterConfigError。"""
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterConfigError) as exc_info:
            ad.send_ack("PID|||X", "AA")
        assert "MSH" in str(exc_info.value)

    def test_send_ack_short_msh_raises(self):
        """MSH 段字段不完整（<10）→ AdapterConfigError。"""
        ad = HL7v2Adapter("H001")
        with pytest.raises(AdapterConfigError):
            ad.send_ack("MSH|^~\\&|A|B|C", "AA")

    def test_send_ack_dry_run_no_socket(self):
        """dry_run_mllp=True（默认） → 不连 socket，仅返回字符串。"""
        ad = HL7v2Adapter("H001")
        msg = _make_msg(control_id="DRY_RUN")
        ack = ad.send_ack(msg, "AA")
        assert ack.startswith("MSH|")

    def test_send_ack_mllp_socket_integration(self):
        """真实 MLLP socket：启动 mini server → send_ack 发送 + 接收 ACK 帧。"""
        # 启动 mini TCP server，接收 1 帧后回 OK
        received: list[bytes] = []
        ready = threading.Event()

        def serve():
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                s.bind(("127.0.0.1", 0))
                s.listen(1)
                port[0] = s.getsockname()[1]
                ready.set()
                s.settimeout(3.0)
                conn, _ = s.accept()
                with conn:
                    conn.settimeout(3.0)
                    buf = b""
                    while b"\x1c" not in buf:
                        chunk = conn.recv(4096)
                        if not chunk:
                            break
                        buf += chunk
                    received.append(buf)

        port: list[int] = [0]
        t = threading.Thread(target=serve, daemon=True)
        t.start()
        ready.wait(timeout=2.0)
        # 配 mllp source + 关闭 dry_run_mllp
        cfg = HL7v2Config(
            source="mllp",
            mllp_host="127.0.0.1",
            mllp_port=port[0],
            dry_run_mllp=False,
        )
        ad = HL7v2Adapter("H001", config=cfg)
        msg = _make_msg(control_id="SOCK_TEST_001")
        ack = ad.send_ack(msg, "AA")
        t.join(timeout=3.0)
        # 收到 1 帧
        assert len(received) == 1
        frame = received[0]
        # MLLP 帧定界符
        assert frame.startswith(b"\x0b")
        assert frame.endswith(b"\x1c\r")
        # 含 ACK 段
        assert b"MSA|AA" in frame
        assert b"SOCK_TEST_001" in frame

    def test_send_ack_mllp_connection_failure_best_effort(self):
        """MLLP 不可达 → best-effort：返回 ACK 字符串 + logger.error，不抛。"""
        cfg = HL7v2Config(
            source="mllp",
            mllp_host="127.0.0.1",
            mllp_port=1,  # 不可达端口
            dry_run_mllp=False,
        )
        # timeout_s 走 Adapter 初始化参数
        ad = HL7v2Adapter("H001", config=cfg, timeout_s=0.5)
        msg = _make_msg(control_id="FAIL_TEST")
        ack = ad.send_ack(msg, "AA")
        # 仍返回编码字符串
        assert ack.startswith("MSH|")


# ============================================================================
# Test 6: 反拟真 + 集成
# ============================================================================
class TestAntiRealismAndIntegration:
    """反拟真纪律 + 端到端 fetch_orders_since 集成。"""

    def test_e2e_fetch_returns_event_with_anti_realism_data(self):
        """完整 fetch_orders_since 流程：OrderEvent 字段均为占位符。"""
        msg = _make_msg(
            order_id="<EXAMPLE_ORDER_E2E>",
            pid3="<EXAMPLE_PATIENT_E2E>",
            rxe2="J01DB01",
            orc12="02",
        )
        ad = HL7v2Adapter("H001")
        ad.load_messages([msg])
        batch = ad.fetch_orders_since(datetime(2026, 1, 1, tzinfo=timezone.utc))
        assert len(batch.events) == 1
        e = batch.events[0]
        # 所有 ID 均为占位
        assert e.order_id == "<EXAMPLE_ORDER_E2E>"
        assert e.patient_pseudo_id == "<EXAMPLE_PATIENT_E2E>"
        assert e.hospital_id == "H001"
        assert e.atc_code == "J01DB01"
        assert e.prescriber_qual == "attending"
        # source_adapter 标记
        assert e.source_adapter == "hl7_v2"

    def test_push_alert_dry_run_returns_true(self):
        """默认 dry_run_push=True → push_alert 返回 True。"""
        ad = HL7v2Adapter("H001")
        from antibiotic_rule_fleet_agent.adapters import AlertPayload
        ok = ad.push_alert(
            "<EXAMPLE_ORDER_X>",
            AlertPayload(order_id="<EXAMPLE_ORDER_X>", decision="block"),
        )
        assert ok is True

    def test_split_spec_helper(self):
        """_split_spec('ORC.2') → ('ORC', 2)。"""
        assert h._split_spec("ORC.2") == ("ORC", 2)
        assert h._split_spec("PID.10") == ("PID", 10)
        with pytest.raises(AdapterConfigError):
            h._split_spec("ORC")
        with pytest.raises(AdapterConfigError):
            h._split_spec("ORC.abc")
