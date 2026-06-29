"""FHIR R4 Adapter 字段映射细化 + Bundle pagination + Issue severity 详细测试。

覆盖范围（Task #21）：
  1. Bundle pagination：server mode 多 Bundle 翻页（Bundle.link[relation=next]）
     + max_pages 截断 + page_size 控制
  2. Coding array 多源合并：ATC 优先 → fallback yibao → fallback hospital_internal
     + priority 重排（mapper.coding_priority 覆盖）
  3. FHIRParseError 携带 issue_severity（fatal/error/warning）+ issue_code + diagnostics
     + as_issue() 返回 OperationOutcome 字典
  4. fetch_with_retry：AdapterFetchError(retriable=True) → 指数退避 → 成功；
     retriable=False → 不重试；parse error → 不重试；重试用尽 → on_fetch_failure + 抛
  5. Coding 缺失：所有 coding 系统都缺 → FHIRParseError(field=coding)
  6. Coding 非法：ATC 不合法（如 "BAD-CODE"） → FHIRParseError(issue_severity=error)
  7. 反拟真：所有 patient / order / reason 均为 <EXAMPLE_*> 占位

总用例 ≥4（task #21 要求），实际 ≥18。
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

from antibiotic_rule_fleet_agent.adapters import (
    AdapterConfigError,
    AdapterFetchError,
    FHIRParseError,
)
from antibiotic_rule_fleet_agent.adapters import fhir_r4 as f
from antibiotic_rule_fleet_agent.adapters.errors import AdapterParseError


# ---- 工具：构造 MedicationRequest resource ----
def _med_req(
    *,
    order_id: str = "<EXAMPLE_MEDREQ_001>",
    patient_ref: str = "Patient/<EXAMPLE_PAT_001>",
    authored_on: str = "2026-06-29T08:00:00Z",
    coding: Optional[List[Dict[str, Any]]] = None,
    requester_role_code: str = "attending",
    requester_display: str = "Dr Smith",
    status: str = "active",
    dosage: Optional[List[Dict[str, Any]]] = None,
    extra_fields: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """构造单条 MedicationRequest resource。"""
    res: Dict[str, Any] = {
        "resourceType": "MedicationRequest",
        "id": order_id,
        "status": status,
        "subject": {"reference": patient_ref},
        "authoredOn": authored_on,
        "medicationCodeableConcept": {"coding": coding or []},
        "requester": {
            "practitionerRole": {"coding": [{"code": requester_role_code}]},
            "display": requester_display,
        },
    }
    if dosage is not None:
        res["dosageInstruction"] = dosage
    if extra_fields:
        res.update(extra_fields)
    return res


def _bundle(entries: List[Dict[str, Any]], link_next: Optional[str] = None) -> Dict[str, Any]:
    b: Dict[str, Any] = {
        "resourceType": "Bundle",
        "type": "collection",
        "entry": [{"resource": e} for e in entries],
    }
    if link_next is not None:
        b["link"] = [{"relation": "next", "url": link_next}]
    return b


# ============================================================================
# Test 1: FHIRParseError · Issue severity / code / diagnostics
# ============================================================================
class TestFHIRParseErrorSeverity:
    def test_basic_error_severity(self):
        """默认 issue_severity = error，issue_code = invalid。"""
        err = FHIRParseError(
            "ATC 缺失",
            adapter_type="fhir_r4",
            field="medicationCodeableConcept.coding",
        )
        assert err.issue_severity == "error"
        assert err.issue_code == "invalid"
        assert "ATC 缺失" in err.diagnostics
        assert isinstance(err, AdapterParseError)  # 继承 AdapterParseError

    def test_fatal_severity(self):
        err = FHIRParseError(
            "resourceType 非法",
            adapter_type="fhir_r4",
            field="resourceType",
            issue_severity="fatal",
            issue_code="structure",
        )
        assert err.issue_severity == "fatal"
        assert err.issue_code == "structure"

    def test_warning_severity(self):
        err = FHIRParseError(
            "subject.reference 缺失",
            adapter_type="fhir_r4",
            field="subject.reference",
            issue_severity="warning",
            issue_code="required",
        )
        assert err.issue_severity == "warning"

    def test_invalid_severity_falls_back_to_error(self):
        err = FHIRParseError(
            "x",
            issue_severity="bogus",
        )
        assert err.issue_severity == "error"  # 自动回退

    def test_as_issue_operationoutcome(self):
        """as_issue() 返回 FHIR OperationOutcome.issue 字典。"""
        err = FHIRParseError(
            "ATC 非法",
            adapter_type="fhir_r4",
            field="medicationCodeableConcept.coding",
            issue_code="invalid",
            issue_severity="error",
            diagnostics="coding 多源合并后仍非法",
        )
        issue = err.as_issue()
        assert issue["severity"] == "error"
        assert issue["code"] == "invalid"
        assert "coding 多源合并" in issue["diagnostics"]
        assert issue["details"]["text"] == issue["diagnostics"]
        assert "medicationCodeableConcept.coding" in issue["expression"]


# ============================================================================
# Test 2: Bundle pagination（server mode）
# ============================================================================
class _StubFHIRClient:
    """FHIR server stub：模拟分页 server。"""

    def __init__(
        self,
        pages: List[Dict[str, Any]],
        *,
        fail_on_first: bool = False,
        next_urls: Optional[List[str]] = None,
    ) -> None:
        self.pages = list(pages)
        self.fail_on_first = fail_on_first
        self.next_urls = next_urls or []
        self.search_called = 0
        self.next_called = 0

    def search_medication_requests(self, since, page_size):
        self.search_called += 1
        if self.fail_on_first and self.search_called == 1:
            raise RuntimeError("simulated network error")
        return self.pages[0]

    def get_next_bundle(self, bundle):
        self.next_called += 1
        idx = self.search_called + self.next_called - 1
        if idx < len(self.pages):
            return self.pages[idx]
        return None


class TestBundlePagination:
    def test_single_page_no_next_link(self):
        """单页 Bundle 无 next link：返回该页全部。"""
        e1 = _med_req(order_id="<EXAMPLE_MEDREQ_P1_1>", coding=[{"system": "ATC", "code": "J01CA00"}])
        e2 = _med_req(order_id="<EXAMPLE_MEDREQ_P1_2>", coding=[{"system": "ATC", "code": "J01DB01"}])
        bundle = _bundle([e1, e2])
        client = _StubFHIRClient(pages=[bundle])
        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_P>",
            config=f.FHIRR4Config(source="server", server_client=client, page_size=50),
        )
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(batch.events) == 2
        assert batch.truncated is False
        assert client.search_called == 1
        assert client.next_called == 0

    def test_multi_page_with_next_link(self):
        """多页 Bundle（next link 引导）→ 全量合并。"""
        e1 = _med_req(order_id="<EXAMPLE_MEDREQ_P1>", coding=[{"system": "ATC", "code": "J01CA00"}])
        e2 = _med_req(
            order_id="<EXAMPLE_MEDREQ_P2>",
            authored_on="2026-06-29T08:10:00Z",
            coding=[{"system": "ATC", "code": "J01DB01"}],
        )
        e3 = _med_req(
            order_id="<EXAMPLE_MEDREQ_P3>",
            authored_on="2026-06-29T08:20:00Z",
            coding=[{"system": "ATC", "code": "J01DD00"}],
        )
        page1 = _bundle([e1, e2], link_next="http://stub/page2")
        page2 = _bundle([e3])  # 第二页无 next
        client = _StubFHIRClient(pages=[page1, page2])
        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_P>",
            config=f.FHIRR4Config(source="server", server_client=client, page_size=2, max_pages=10),
        )
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(batch.events) == 3
        assert batch.truncated is False
        assert client.search_called == 1
        assert client.next_called == 1
        order_ids = [e.order_id for e in batch.events]
        assert "<EXAMPLE_MEDREQ_P1>" in order_ids
        assert "<EXAMPLE_MEDREQ_P3>" in order_ids

    def test_max_pages_truncation(self):
        """max_pages 触发截断（truncated=True）。"""
        # 准备 5 页
        pages = []
        for i in range(5):
            e = _med_req(
                order_id=f"<EXAMPLE_MEDREQ_TRUNC_{i}>",
                authored_on=f"2026-06-29T08:{i:02d}:00Z",
                coding=[{"system": "ATC", "code": "J01CA00"}],
            )
            link = f"http://stub/page{i+2}" if i < 4 else None
            pages.append(_bundle([e], link_next=link))
        client = _StubFHIRClient(pages=pages)
        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_P>",
            config=f.FHIRR4Config(source="server", server_client=client, max_pages=2),
        )
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert batch.truncated is True
        # 只应拉 2 页（受 max_pages=2 限制）
        assert len(batch.events) == 2

    def test_server_fetch_failure_raises_adapter_fetch_error(self):
        """server_client.search 抛错 → AdapterFetchError(retriable=True)。"""
        client = _StubFHIRClient(pages=[], fail_on_first=True)
        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_P>",
            config=f.FHIRR4Config(source="server", server_client=client),
        )
        with pytest.raises(AdapterFetchError) as exc_info:
            ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert exc_info.value.retriable is True
        assert "FHIR search 失败" in str(exc_info.value)

    def test_server_missing_search_method_raises_config_error(self):
        """client 缺 search_medication_requests 方法 → AdapterConfigError。"""
        class _BadClient:
            pass

        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_P>",
            config=f.FHIRR4Config(source="server", server_client=_BadClient()),
        )
        with pytest.raises(AdapterConfigError):
            ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))

    def test_server_source_no_client_returns_empty(self):
        """server source + 无 client → dry-run 空批。"""
        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_P>",
            config=f.FHIRR4Config(source="server"),
        )
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert batch.events == []
        assert batch.truncated is False


# ============================================================================
# Test 3: Coding array 多源合并
# ============================================================================
class TestCodingArrayMerge:
    def test_atc_priority_over_internal(self):
        """ATC 优先于 hospital_internal。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_ATC>",
            coding=[
                {"system": "hospital_internal", "code": "ANT-999"},
                {"system": "ATC", "code": "J01DD00"},
            ],
        )
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>")
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(batch.events) == 1
        assert batch.events[0].atc_code == "J01DD00"

    def test_atc_missing_falls_back_to_yibao(self):
        """无 ATC → fallback yibao。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_YIBAO>",
            coding=[
                {"system": "hospital_internal", "code": "ANT-X"},
                {"system": "yibao", "code": "J01DB01"},
            ],
        )
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>")
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(batch.events) == 1
        assert batch.events[0].atc_code == "J01DB01"

    def test_atc_missing_falls_back_to_internal(self):
        """无 ATC 无 yibao → fallback hospital_internal。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_INT>",
            coding=[
                {"system": "hospital_internal", "code": "J01DH00"},
            ],
        )
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>")
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(batch.events) == 1
        assert batch.events[0].atc_code == "J01DH00"

    def test_coding_priority_override(self):
        """通过 FHIRFieldMapper.coding_priority 覆盖：yibao 优先。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_PRIO>",
            coding=[
                {"system": "ATC", "code": "J01CA00"},
                {"system": "yibao", "code": "J01DD00"},
            ],
        )
        # 自定义 priority：yibao 优先于 ATC
        custom_mapper = f.FHIRFieldMap(
            coding_priority=("yibao", "ATC", "hospital_internal"),
            fallback_coding=("hospital_internal",),
        )
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>", field_mapper=custom_mapper)
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert batch.events[0].atc_code == "J01DD00"

    def test_coding_uri_form_matches_priority(self):
        """完整 URI（http://www.whocc.no/atc）匹配到 "ATC" 桶。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_URI>",
            coding=[
                {"system": "http://www.whocc.no/atc", "code": "J01CA00"},
                {"system": "hospital_internal", "code": "ANT-Z"},
            ],
        )
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>")
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert batch.events[0].atc_code == "J01CA00"

    def test_coding_all_missing_raises_fhir_parse_error(self):
        """所有 coding system 均无 ATC5 → FHIRParseError(issue_severity=error)。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_NOCODING>",
            coding=[
                {"system": "hospital_internal", "code": "ANT-NON-ATC"},
                {"system": "yibao", "code": "YB-NON-ATC"},
            ],
        )
        captured: List[BaseException] = []

        def on_fail(payload, exc):
            captured.append(exc)

        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>", on_parse_failure=on_fail)
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        # 解析失败 → 入 DLQ → batch.events 空
        assert batch.events == []
        assert len(captured) == 1
        err = captured[0]
        assert isinstance(err, FHIRParseError)
        assert err.issue_severity == "error"
        assert err.issue_code == "invalid"
        assert "ATC" in err.diagnostics
        issue = err.as_issue()
        assert issue["severity"] == "error"

    def test_coding_invalid_atc_format_raises_error(self):
        """ATC 格式非法（不是 ATC5） → FHIRParseError。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_BADATC>",
            coding=[{"system": "ATC", "code": "BAD-CODE"}],
        )
        captured: List[BaseException] = []

        def on_fail(payload, exc):
            captured.append(exc)

        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>", on_parse_failure=on_fail)
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert batch.events == []
        assert len(captured) == 1
        assert captured[0].issue_severity == "error"


# ============================================================================
# Test 4: fetch_with_retry
# ============================================================================
class _SleepSpy:
    def __init__(self) -> None:
        self.calls: List[float] = []

    def __call__(self, delay: float) -> None:
        self.calls.append(delay)


class TestFetchWithRetry:
    def test_retriable_failure_then_success(self):
        """AdapterFetchError(retriable=True) → 第二次 fetch 成功。"""
        spy = _SleepSpy()
        e1 = _med_req(
            order_id="<EXAMPLE_MEDREQ_RETRY_1>",
            coding=[{"system": "ATC", "code": "J01CA00"}],
        )
        first_bundle = _bundle([e1])

        class _FailFirstClient(_StubFHIRClient):
            def __init__(self):
                super().__init__(pages=[first_bundle])
                self._attempt = 0

            def search_medication_requests(self, since, page_size):
                self._attempt += 1
                if self._attempt == 1:
                    raise AdapterFetchError(
                        "simulated transient",
                        adapter_type="fhir_r4",
                        retriable=True,
                    )
                return self.pages[0]

        client = _FailFirstClient()
        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_R>",
            config=f.FHIRR4Config(
                source="server",
                server_client=client,
                retry_attempts=3,
                retry_backoff_base_s=0.1,
            ),
            _sleep_fn=spy,
        )
        batch = ad.fetch_with_retry(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        # 第一次 fetch_with_retry 失败 + 第二次成功
        assert len(batch.events) == 1
        # 退避仅调用一次（第二次失败前 + 第一次 sleep；第二次成功后无 sleep）
        assert len(spy.calls) >= 1
        # 退避序列呈指数：0.1, 0.2
        if len(spy.calls) >= 2:
            assert spy.calls[1] > spy.calls[0]

    def test_non_retriable_failure_no_retry(self):
        """AdapterFetchError(retriable=False) → 不重试，直接抛。"""
        spy = _SleepSpy()

        class _NonRetriableClient:
            def __init__(self):
                self.search_calls = 0

            def search_medication_requests(self, since, page_size):
                self.search_calls += 1
                raise AdapterFetchError(
                    "config 错误，不重试",
                    adapter_type="fhir_r4",
                    retriable=False,
                )

        client = _NonRetriableClient()
        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_R>",
            config=f.FHIRR4Config(
                source="server",
                server_client=client,
                retry_attempts=5,
                retry_backoff_base_s=0.1,
            ),
            _sleep_fn=spy,
        )
        with pytest.raises(AdapterFetchError) as exc_info:
            ad.fetch_with_retry(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert exc_info.value.retriable is False
        assert client.search_calls == 1  # 仅尝试 1 次
        assert spy.calls == []  # 不应触发 sleep

    def test_retry_exhausted_invokes_callback(self):
        """重试用尽 → 调 on_fetch_failure 回调 + 抛 AdapterFetchError。"""
        spy = _SleepSpy()
        captured: List[BaseException] = []

        def on_fail(payload, exc):
            captured.append(exc)

        class _AlwaysFailClient:
            def search_medication_requests(self, since, page_size):
                raise AdapterFetchError(
                    "持续失败",
                    adapter_type="fhir_r4",
                    retriable=True,
                )

        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_R>",
            config=f.FHIRR4Config(
                source="server",
                server_client=_AlwaysFailClient(),
                retry_attempts=3,
                retry_backoff_base_s=0.05,
            ),
            _sleep_fn=spy,
            on_fetch_failure=on_fail,
        )
        with pytest.raises(AdapterFetchError):
            ad.fetch_with_retry(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(captured) == 1
        assert "持续失败" in str(captured[0])

    def test_parse_error_not_retried(self):
        """FHIRParseError → 不重试，直接抛（每条已在 fetch 阶段入 DLQ）。"""
        spy = _SleepSpy()
        # 缺 id 触发 FHIRParseError(issue_severity=fatal)
        bad_res: Dict[str, Any] = {
            "resourceType": "MedicationRequest",
            "id": "",  # 缺 id
            "subject": {"reference": "Patient/<EXAMPLE_PAT>"},
            "authoredOn": "2026-06-29T08:00:00Z",
            "medicationCodeableConcept": {"coding": [{"system": "ATC", "code": "J01CA00"}]},
            "requester": {"practitionerRole": {"coding": [{"code": "attending"}]}},
        }
        # 用 memory source 触发：单条解析失败不入 batch 但 fetch 整体不抛；
        # 故此处测 fetch_with_retry 在 server mode + client 抛 FHIRParseError：
        class _FHIRParseErrorClient:
            def search_medication_requests(self, since, page_size):
                # 故意抛 FHIRParseError（极少见，但若 client 校验失败会出现）
                raise FHIRParseError(
                    "server 端校验失败",
                    issue_severity="fatal",
                )

        ad = f.FHIRR4Adapter(
            "<EXAMPLE_HOSP_R>",
            config=f.FHIRR4Config(
                source="server",
                server_client=_FHIRParseErrorClient(),
                retry_attempts=3,
                retry_backoff_base_s=0.05,
            ),
            _sleep_fn=spy,
        )
        with pytest.raises(FHIRParseError):
            ad.fetch_with_retry(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert spy.calls == []  # 不应触发 sleep（parse error 不重试）


# ============================================================================
# Test 5: FHIRFieldMapper & YAML 加载
# ============================================================================
class TestFHIRFieldMapper:
    def test_default_coding_priority(self):
        mapper = f.FHIRFieldMap()
        assert "ATC" in mapper.coding_priority
        assert "hospital_internal" in mapper.coding_priority
        assert "yibao" in mapper.coding_priority

    def test_coding_priority_for(self):
        mapper = f.FHIRFieldMap(coding_priority=("ATC", "yibao"))
        assert mapper.coding_priority_for("ATC") == 0
        assert mapper.coding_priority_for("yibao") == 1
        assert mapper.coding_priority_for("unknown") == -1

    def test_coding_priority_for_uri_form(self):
        mapper = f.FHIRFieldMap()
        # 完整 URI 形式匹配到 "ATC" 桶（默认 priority 中短名在前，URI 在后）
        pos_atc = mapper.coding_priority_for("ATC")
        pos_uri = mapper.coding_priority_for("http://www.whocc.no/atc")
        assert pos_atc == 0
        assert pos_uri >= 0
        assert pos_uri != pos_atc  # URI 与短名位置不同（任一为正均可匹配）

    def test_load_field_map_yaml_default(self):
        """默认 YAML 加载：复用现有 field_map.yaml。"""
        default_path = Path(f.__file__).parent / f.DEFAULT_FIELD_MAP_YAML
        if not default_path.is_file():
            pytest.skip("default field_map.yaml 不存在，跳过")
        mapper = f.load_fhir_field_map_yaml(default_path)
        assert mapper.fhir_field_map_version
        assert "ATC" in mapper.coding_priority

    def test_load_field_map_yaml_missing_file_raises(self, tmp_path):
        with pytest.raises(AdapterConfigError) as exc_info:
            f.load_fhir_field_map_yaml(tmp_path / "nope.yaml")
        assert "不存在" in str(exc_info.value)

    def test_load_field_map_yaml_invalid_top_level(self, tmp_path):
        p = tmp_path / "bad.yaml"
        p.write_text("- not\n- a\n- dict\n", encoding="utf-8")
        with pytest.raises(AdapterConfigError):
            f.load_fhir_field_map_yaml(p)


# ============================================================================
# Test 6: 反拟真 + 基本回归
# ============================================================================
class TestAntiRealisticAndSmoke:
    def test_no_real_patient_id_or_lot_in_default_bundle(self):
        """默认 FHIR_BUNDLE 含 <EXAMPLE_*> 占位符。"""
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>")
        # memory mode 注入任意 bundle 后正常返回
        e1 = _med_req(order_id="<EXAMPLE_ORDER_001>", coding=[{"system": "ATC", "code": "J01CA00"}])
        ad.load_bundle(_bundle([e1]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(batch.events) == 1
        # 确认 placeholder 而非真实住院号
        pid = batch.events[0].patient_pseudo_id
        assert pid == "<EXAMPLE_PAT_001>"
        # 不应出现 8 位以上连续数字（疑似真实住院号）
        import re
        assert not re.search(r"\d{8,}", pid)

    def test_subject_reference_with_no_slash_kept_as_is(self):
        """subject.reference 无 "/" 时整串作为 patient_pseudo_id。"""
        res = _med_req(
            patient_ref="<EXAMPLE_PAT_PLAIN>",
            coding=[{"system": "ATC", "code": "J01CA00"}],
        )
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>")
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert batch.events[0].patient_pseudo_id == "<EXAMPLE_PAT_PLAIN>"

    def test_missing_subject_reference_raises_warning(self):
        """subject.reference 缺失 → FHIRParseError(issue_severity=warning)。"""
        captured: List[BaseException] = []

        def on_fail(payload, exc):
            captured.append(exc)

        res: Dict[str, Any] = {
            "resourceType": "MedicationRequest",
            "id": "<EXAMPLE_MEDREQ_NOSUB>",
            "subject": {},  # 缺 reference
            "authoredOn": "2026-06-29T08:00:00Z",
            "medicationCodeableConcept": {"coding": [{"system": "ATC", "code": "J01CA00"}]},
            "requester": {"practitionerRole": {"coding": [{"code": "attending"}]}},
        }
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>", on_parse_failure=on_fail)
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert batch.events == []
        assert len(captured) == 1
        assert captured[0].issue_severity == "warning"
        assert captured[0].field == "subject.reference"

    def test_resolve_status_field_coverage_smoke(self):
        """简单 smoke：happy path 完整字段填充。"""
        res = _med_req(
            order_id="<EXAMPLE_MEDREQ_SMOKE>",
            patient_ref="Patient/<EXAMPLE_PAT_SMOKE>",
            coding=[{"system": "ATC", "code": "J01CA00"}],
            requester_role_code="attending",
            dosage=[
                {
                    "doseAndRate": [{"doseQuantity": {"value": 1.0, "unit": "g"}}],
                    "route": {"coding": [{"code": "PO"}]},
                }
            ],
        )
        ad = f.FHIRR4Adapter("<EXAMPLE_HOSP_P>")
        ad.load_bundle(_bundle([res]))
        batch = ad.fetch_orders_since(datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc))
        assert len(batch.events) == 1
        evt = batch.events[0]
        assert evt.order_id == "<EXAMPLE_MEDREQ_SMOKE>"
        assert evt.patient_pseudo_id == "<EXAMPLE_PAT_SMOKE>"
        assert evt.atc_code == "J01CA00"
        assert evt.prescriber_qual == "attending"
        assert evt.dose and "1.0" in evt.dose
        assert evt.route == "PO"