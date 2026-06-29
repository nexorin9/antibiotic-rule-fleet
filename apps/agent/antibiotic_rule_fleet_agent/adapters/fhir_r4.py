"""FHIR R4 MedicationRequest Adapter（详细版 · Task #21）。

使用 fhirclient 拉取 MedicationRequest resource，字段映射：
    order_id            <- MedicationRequest.id
    patient_pseudo_id   <- subject.reference（取末段）
    atc_code            <- medicationCodeableConcept.coding[system∈CODING_SYSTEM_PRIORITY].code
    prescriber_qual     <- requester.practitionerRole.code（取 project-level 枚举）
    order_ts            <- authoredOn

设计要点（Task #21 强化）：
- FHIRFieldMapper 类：解耦字段映射 / 编码系统优先级 / fallback 编码，
  便于 Task #23 做字段映射版本化兼容性校验；
- Bundle pagination：FHIR Bundle.link[relation=next] 多次迭代拉取，
  page_size + max_pages 双重上限，避免内存爆炸；
- coding array 多源合并：ATC 优先（默认）→ 院内编码（hospital_internal）
  → 医保编码（yibao）；priority 列表可由 FHIRFieldMapper.coding_priority 覆盖；
- FHIRParseError（继承 AdapterParseError）携带 issue_severity / issue_code /
  diagnostics，便于 DLQ 留痕为 OperationOutcome 格式；
- fetch_with_retry：3 次指数退避，区别处理 retriable / 非 retriable / parse error；
- YAML 加载占位（field_map.yaml）复用现有结构；如配置中找不到则使用内置
  DEFAULT_FIELD_MAP（与 task #21 FHIRFieldMapper 一致）。

字段映射版本：fhir_field_map_version="1.0.0"（与 Task #23 adapter-compat.ts 联动）。
"""
from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence

from .base import (
    HISAdapter,
    OrderEvent,
    OrderEventBatch,
    AdapterHealth,
    AlertPayload,
    PRESCRIBER_QUAL_CODES,
)
from .errors import (
    AdapterConfigError,
    AdapterFetchError,
    FHIRParseError,
)

logger = logging.getLogger(__name__)

# DLQ 失败回调签名：(raw_payload: str, exc: BaseException) -> None
OnFailureCallback = Callable[[str, BaseException], None]


# ---- 编码系统优先级（默认） ----
# 完整 URL（http://www.whocc.no/atc）也归并到 "ATC" 桶；兼容短名 / 完整 URI。
DEFAULT_CODING_SYSTEM_PRIORITY: tuple = (
    "ATC",
    "http://www.whocc.no/atc",
    "hospital_internal",
    "yibao",
)


# ---- 默认字段映射：FHIR 元素路径 -> 项目级 OrderEvent 字段 ----
DEFAULT_FIELD_MAP: Dict[str, str] = {
    "order_id": "id",
    "patient_pseudo_id": "subject.reference",
    "atc_code": "medicationCodeableConcept.coding",
    "prescriber_qual": "requester.practitionerRole",
    "order_ts": "authoredOn",
    "dose": "dosageInstruction[0].doseAndRate[0].doseQuantity",
    "route": "dosageInstruction[0].route",
}

# ---- 默认 fallback 编码系统（atc 主映射缺位时的备选） ----
DEFAULT_FALLBACK_CODING: tuple = ("yibao", "hospital_internal")

# ---- 字段映射版本（与 Task #23 adapter-compat.ts 联动） ----
DEFAULT_FHIR_FIELD_MAP_VERSION = "1.0.0"
DEFAULT_SCHEMA_VERSION = "1.0.0"

# ---- Bundle pagination ----
DEFAULT_PAGE_SIZE = 50
DEFAULT_MAX_PAGES = 20

# ---- fetch_with_retry ----
DEFAULT_RETRY_ATTEMPTS = 3
DEFAULT_RETRY_BACKOFF_BASE_S = 0.5

# 默认字段映射 YAML 文件路径（与 HL7 v2 共用，schema_version 区分）
DEFAULT_FIELD_MAP_YAML = "field_map.yaml"


# ============================================================================
# FHIRFieldMapper · 字段映射 + 编码优先级版本化容器
# ============================================================================
@dataclass
class FHIRFieldMap:
    """从 YAML 加载 / 构造的 FHIR 字段映射配置。

    与 HL7v2FieldMap 对齐；含 schema_version + fhir_field_map_version
    便于 Task #23 做兼容性校验。
    """

    field_map: Dict[str, str] = field(default_factory=dict)
    coding_priority: tuple = DEFAULT_CODING_SYSTEM_PRIORITY
    fallback_coding: tuple = DEFAULT_FALLBACK_CODING
    schema_version: str = DEFAULT_SCHEMA_VERSION
    version: str = DEFAULT_FHIR_FIELD_MAP_VERSION
    fhir_field_map_version: str = DEFAULT_FHIR_FIELD_MAP_VERSION
    description: str = ""

    def coding_priority_for(self, sys_value: str) -> int:
        """返回编码系统在优先级列表中的位置（越小越优先）；不在列表返回 -1。"""
        if not sys_value:
            return -1
        for i, s in enumerate(self.coding_priority):
            if sys_value == s or sys_value.endswith(s) or s.endswith(sys_value):
                return i
        return -1


def load_fhir_field_map_yaml(path: Path) -> FHIRFieldMap:
    """从 YAML 文件加载 FHIR 字段映射。失败抛 AdapterConfigError。"""
    try:
        import yaml
    except ImportError as exc:
        raise AdapterConfigError(
            "PyYAML 未安装（pip install pyyaml）",
            adapter_type="fhir_r4",
        ) from exc
    p = Path(path)
    if not p.is_file():
        raise AdapterConfigError(
            f"field_map YAML 文件不存在：{p}",
            adapter_type="fhir_r4",
        )
    try:
        with p.open("r", encoding="utf-8") as fp:
            data = yaml.safe_load(fp) or {}
    except (OSError, yaml.YAMLError) as exc:
        raise AdapterConfigError(
            f"field_map YAML 解析失败：{exc}",
            adapter_type="fhir_r4",
        ) from exc
    if not isinstance(data, dict):
        raise AdapterConfigError(
            f"field_map YAML 顶层必须是 dict，实际 {type(data).__name__}",
            adapter_type="fhir_r4",
        )
    raw_coding = data.get("coding_priority")
    coding_priority: tuple = tuple(raw_coding) if isinstance(raw_coding, list) else DEFAULT_CODING_SYSTEM_PRIORITY
    raw_fb = data.get("fallback_coding")
    fallback_coding: tuple = tuple(raw_fb) if isinstance(raw_fb, list) else DEFAULT_FALLBACK_CODING
    raw_field = data.get("fhir_field_map") or {}
    if not isinstance(raw_field, dict):
        raw_field = {}
    return FHIRFieldMap(
        field_map=dict(raw_field) if raw_field else dict(DEFAULT_FIELD_MAP),
        coding_priority=coding_priority,
        fallback_coding=fallback_coding,
        schema_version=str(data.get("schema_version", DEFAULT_SCHEMA_VERSION)),
        version=str(data.get("version", DEFAULT_FHIR_FIELD_MAP_VERSION)),
        fhir_field_map_version=str(
            data.get("fhir_field_map_version", DEFAULT_FHIR_FIELD_MAP_VERSION)
        ),
        description=str(data.get("description", "")),
    )


# ============================================================================
# FHIR R4 Config & Adapter
# ============================================================================
@dataclass
class FHIRR4Config:
    """FHIR R4 Adapter 配置。"""

    source: str = "memory"  # "memory" / "server"
    server_base: Optional[str] = None
    patient_id: Optional[str] = None
    since_param: str = "_lastUpdated"
    dry_run_push: bool = True
    # Bundle pagination 上限
    page_size: int = DEFAULT_PAGE_SIZE
    max_pages: int = DEFAULT_MAX_PAGES
    # fetch_with_retry
    retry_attempts: int = DEFAULT_RETRY_ATTEMPTS
    retry_backoff_base_s: float = DEFAULT_RETRY_BACKOFF_BASE_S
    # 字段映射 YAML（None=不加载；""=默认 adapters/field_map.yaml；绝对路径=直接使用）
    field_map_yaml_path: Optional[str] = ""
    # FHIR 客户端注入（用于 server 模式单测 / 测试替身）
    server_client: Optional[Any] = None  # fhirclient.Server 子类实例


def _is_fhir_coding_priority_match(coding: Dict[str, Any], priority: tuple) -> bool:
    """判断 coding.system 是否匹配优先级列表中任一（支持短名 / 完整 URI 双向匹配）。"""
    sys_v = coding.get("system") or ""
    if not sys_v:
        return False
    for p in priority:
        if sys_v == p or sys_v.endswith(p) or p.endswith(sys_v):
            return True
    return False


def _coding_priority_key(coding: Dict[str, Any], mapper: FHIRFieldMap) -> int:
    """返回 coding 在优先级列表中的位置（用于排序）。"""
    sys_v = coding.get("system") or ""
    return mapper.coding_priority_for(sys_v)


class FHIRR4Adapter(HISAdapter):
    adapter_type = "fhir_r4"

    def __init__(
        self,
        hospital_id: str,
        *,
        config: Optional[FHIRR4Config] = None,
        field_mapper: Optional[FHIRFieldMap] = None,
        fetch_limit: int = 500,
        timeout_s: float = 5.0,
        on_parse_failure: Optional[OnFailureCallback] = None,
        on_fetch_failure: Optional[OnFailureCallback] = None,
        _sleep_fn: Optional[Callable[[float], None]] = None,
    ) -> None:
        super().__init__(hospital_id, fetch_limit=fetch_limit, timeout_s=timeout_s)
        self.config = config or FHIRR4Config()
        # 字段映射：注入 → YAML → 默认
        if field_mapper is not None:
            self.field_mapper = field_mapper
        else:
            self.field_mapper = self._load_field_mapper_from_yaml()
        # Bundle 状态（memory / server 都使用同一组缓存 / cursor）
        self._bundles: List[Dict[str, Any]] = []
        self._cursor = 0
        self._healthy = True
        # 失败回调
        self._on_parse_failure = on_parse_failure
        self._on_fetch_failure = on_fetch_failure
        # sleep 替身（fetch_with_retry 测试用）
        self._sleep_fn = _sleep_fn or time.sleep

    # ---- YAML 加载 ----
    def _load_field_mapper_from_yaml(self) -> FHIRFieldMap:
        p = self.config.field_map_yaml_path
        if p is None:
            return FHIRFieldMap()  # 不加载
        if isinstance(p, str) and not p:
            yaml_path = Path(__file__).parent / DEFAULT_FIELD_MAP_YAML
        elif isinstance(p, str) and not os.path.isabs(p):
            yaml_path = Path.cwd() / p
        else:
            yaml_path = Path(p)
        try:
            return load_fhir_field_map_yaml(yaml_path)
        except AdapterConfigError as exc:
            logger.warning(
                "FHIR R4 field_map.yaml 加载失败，使用默认映射：%s", exc
            )
            return FHIRFieldMap()

    # ---- Bundle 注入 / 重置（memory source 测试钩子） ----
    def load_bundle(self, bundle: Dict[str, Any]) -> None:
        """注入一个 FHIR Bundle（用于 demo / 单元测试）。"""
        self._bundles.append(bundle)

    def reset(self) -> None:
        self._bundles = []
        self._cursor = 0

    # ---- fetch ----
    def fetch_orders_since(self, since: datetime) -> OrderEventBatch:
        if self.config.source == "memory":
            return self._fetch_from_memory(since)
        if self.config.source == "server":
            return self._fetch_from_server(since)
        raise AdapterConfigError(
            f"未知 source：{self.config.source!r}",
            adapter_type=self.adapter_type,
        )

    def fetch_with_retry(self, since: datetime) -> OrderEventBatch:
        """带重试的 fetch_orders_since（3 次指数退避）。"""
        attempts = max(1, int(self.config.retry_attempts))
        base = max(0.0, float(self.config.retry_backoff_base_s))
        last_exc: Optional[BaseException] = None
        for i in range(attempts):
            try:
                return self.fetch_orders_since(since)
            except (FHIRParseError, AdapterConfigError):
                # 解析 / 配置错误不重试
                raise
            except AdapterFetchError as exc:
                last_exc = exc
                if not exc.retriable:
                    break
                delay = base * (2 ** i) if i < attempts - 1 else 0.0
                logger.warning(
                    "FHIR R4 fetch_with_retry 失败 %d/%d hospital_id=%s delay=%.2fs err=%s",
                    i + 1,
                    attempts,
                    self.hospital_id,
                    delay,
                    exc,
                )
                if delay > 0:
                    self._sleep_fn(delay)
                continue
        # 重试用尽
        if last_exc is not None:
            logger.error(
                "FHIR R4 fetch_with_retry 重试用尽 hospital_id=%s err=%s",
                self.hospital_id,
                last_exc,
            )
            if self._on_fetch_failure is not None:
                try:
                    self._on_fetch_failure("", last_exc)
                except Exception as cb_exc:
                    logger.error("on_fetch_failure 回调异常：%s", cb_exc)
            raise last_exc
        raise AdapterFetchError(
            "fetch_with_retry 异常退出",
            adapter_type=self.adapter_type,
            retriable=True,
        )

    # ---- memory 模式 ----
    def _fetch_from_memory(self, since: datetime) -> OrderEventBatch:
        events: List[OrderEvent] = []
        next_since = since
        truncated = False
        # 合并所有 bundle 的 entries（保留 MedicationRequest）
        entries: List[Dict[str, Any]] = []
        for b in self._bundles:
            for e in b.get("entry", []) or []:
                res = e.get("resource", {})
                if isinstance(res, dict) and res.get("resourceType") == "MedicationRequest":
                    entries.append(res)
        if len(entries) > self.fetch_limit:
            truncated = True
        for res in entries:
            if len(events) >= self.fetch_limit:
                truncated = True
                break
            try:
                evt = self._parse_resource(res)
            except FHIRParseError as exc:
                logger.warning(
                    "FHIR R4 解析失败 hospital_id=%s field=%s severity=%s err=%s",
                    self.hospital_id,
                    exc.field,
                    exc.issue_severity,
                    exc,
                )
                if self._on_parse_failure is not None:
                    try:
                        self._on_parse_failure(json.dumps(res, ensure_ascii=False), exc)
                    except Exception as cb_exc:
                        logger.error("on_parse_failure 回调异常：%s", cb_exc)
                continue
            if evt.order_ts < since:
                continue
            events.append(evt)
            if evt.order_ts > next_since:
                next_since = evt.order_ts
        return OrderEventBatch(events=events, next_since=next_since, truncated=truncated)

    # ---- server 模式（Bundle pagination）----
    def _fetch_from_server(self, since: datetime) -> OrderEventBatch:
        """从 FHIR server 拉取并自动翻页。

        拉取策略：
          - 通过 config.server_client 注入的 client（用于单测 / 占位），
            或 fhirclient.Server（默认占位 dry-run）；
          - 每页取 page_size 条 MedicationRequest，超过 max_pages 触发 truncated=True；
          - Bundle.link[relation=next] 跟随翻页；
          - 单条解析失败入 DLQ，单页 fetch 失败抛 AdapterFetchError（保留 retriable 标志）；
        """
        client = self.config.server_client
        events: List[OrderEvent] = []
        next_since = since
        truncated = False
        page_count = 0
        try:
            bundles = self._iter_bundles_from_server(client, since)
        except (AdapterFetchError, AdapterConfigError, FHIRParseError):
            raise
        except Exception as exc:
            raise AdapterFetchError(
                f"FHIR server 拉取失败：{exc}",
                adapter_type=self.adapter_type,
                retriable=True,
                cause=exc,
            ) from exc
        for bundle in bundles:
            page_count += 1
            if page_count > self.config.max_pages:
                truncated = True
                break
            for entry in bundle.get("entry", []) or []:
                if len(events) >= self.fetch_limit:
                    truncated = True
                    break
                res = entry.get("resource", {})
                if not (isinstance(res, dict) and res.get("resourceType") == "MedicationRequest"):
                    continue
                try:
                    evt = self._parse_resource(res)
                except FHIRParseError as exc:
                    logger.warning(
                        "FHIR R4 server 解析失败 hospital_id=%s field=%s severity=%s",
                        self.hospital_id,
                        exc.field,
                        exc.issue_severity,
                    )
                    if self._on_parse_failure is not None:
                        try:
                            self._on_parse_failure(json.dumps(res, ensure_ascii=False), exc)
                        except Exception:
                            pass
                    continue
                if evt.order_ts < since:
                    continue
                events.append(evt)
                if evt.order_ts > next_since:
                    next_since = evt.order_ts
        return OrderEventBatch(events=events, next_since=next_since, truncated=truncated)

    def _iter_bundles_from_server(
        self, client: Optional[Any], since: datetime
    ) -> List[Dict[str, Any]]:
        """迭代 server Bundle 列表（默认 dry-run 返回空；测试可注入 client）。

        client 协议：
          - search_medication_requests(since, page_size) -> Bundle dict
          - get_next_bundle(bundle) -> Optional[Bundle dict]
        """
        if client is None:
            # 占位：真实 FHIR 端点未注入时返回空批（保持 dry-run 行为）
            logger.debug(
                "FHIR R4 server source dry-run (no client) hospital_id=%s",
                self.hospital_id,
            )
            return []
        bundles: List[Dict[str, Any]] = []
        try:
            current = client.search_medication_requests(
                since=since, page_size=self.config.page_size
            )
        except AttributeError as exc:
            raise AdapterConfigError(
                "server_client 缺少 search_medication_requests 方法",
                adapter_type=self.adapter_type,
            ) from exc
        except (AdapterFetchError, FHIRParseError):
            raise
        except Exception as exc:
            raise AdapterFetchError(
                f"FHIR search 失败：{exc}",
                adapter_type=self.adapter_type,
                retriable=True,
                cause=exc,
            ) from exc
        while current is not None:
            bundles.append(current)
            # 翻页：跟随 Bundle.link[relation=next]
            next_link = self._find_next_link(current)
            if next_link is None:
                break
            try:
                current = client.get_next_bundle(current)
            except (AdapterFetchError, FHIRParseError):
                raise
            except Exception as exc:
                raise AdapterFetchError(
                    f"FHIR 翻页失败：{exc}",
                    adapter_type=self.adapter_type,
                    retriable=True,
                    cause=exc,
                ) from exc
        return bundles

    @staticmethod
    def _find_next_link(bundle: Dict[str, Any]) -> Optional[str]:
        """从 FHIR Bundle.link[] 提取 relation=next 的 url。"""
        for link in bundle.get("link", []) or []:
            if not isinstance(link, dict):
                continue
            if link.get("relation") == "next":
                url = link.get("url")
                if isinstance(url, str) and url:
                    return url
        return None

    # ---- 解析 ----
    def _parse_resource(self, res: Dict[str, Any]) -> OrderEvent:
        if not isinstance(res, dict):
            raise FHIRParseError(
                f"resource 非字典：{type(res).__name__}",
                adapter_type=self.adapter_type,
                field="resource",
                issue_code="invalid",
                issue_severity="fatal",
                diagnostics=f"resource 非 dict：{type(res).__name__}",
            )
        if res.get("resourceType") != "MedicationRequest":
            raise FHIRParseError(
                f"resourceType 异常：{res.get('resourceType')!r}",
                adapter_type=self.adapter_type,
                field="resourceType",
                issue_code="invalid",
                issue_severity="fatal",
                diagnostics=f"仅支持 MedicationRequest，实际 {res.get('resourceType')!r}",
            )
        order_id = str(res.get("id", "")).strip()
        if not order_id:
            raise FHIRParseError(
                "MedicationRequest.id 缺失",
                adapter_type=self.adapter_type,
                field="id",
                issue_code="required",
                issue_severity="error",
                diagnostics="MedicationRequest.id 为空字符串或缺失",
            )

        # subject.reference → patient_pseudo_id
        patient_pseudo_id = self._extract_subject_reference(res.get("subject"))
        if not patient_pseudo_id:
            raise FHIRParseError(
                "subject.reference 缺失或为空",
                adapter_type=self.adapter_type,
                field="subject.reference",
                issue_code="required",
                issue_severity="warning",
                diagnostics="subject.reference 缺失或格式非法",
            )

        # medicationCodeableConcept.coding -> atc_code（含 fallback）
        med = res.get("medicationCodeableConcept") or {}
        atc_code = self._extract_coding(med.get("coding") or [])

        # requester -> prescriber_qual
        requester = res.get("requester") or {}
        prescriber_qual = self._extract_requester_qual(requester)

        # authoredOn -> order_ts
        order_ts = self._parse_fhir_datetime(res.get("authoredOn"))

        # 验证必填
        if not atc_code or not OrderEvent.atc5_is_valid(atc_code):
            raise FHIRParseError(
                f"ATC coding 缺失或非法：{atc_code!r}",
                adapter_type=self.adapter_type,
                field="medicationCodeableConcept.coding",
                issue_code="invalid",
                issue_severity="error",
                diagnostics=(
                    f"coding 多源合并后仍为空或非法 ATC5：{atc_code!r}"
                ),
            )
        if prescriber_qual not in PRESCRIBER_QUAL_CODES:
            raise FHIRParseError(
                f"prescriber_qual 缺失或未识别：{prescriber_qual!r}",
                adapter_type=self.adapter_type,
                field="requester",
                issue_code="invalid",
                issue_severity="error",
                diagnostics=f"未匹配任何 project-level 资质码：{prescriber_qual!r}",
            )
        if order_ts is None:
            raise FHIRParseError(
                "authoredOn 缺失或格式非法",
                adapter_type=self.adapter_type,
                field="authoredOn",
                issue_code="required",
                issue_severity="error",
                diagnostics="authoredOn 缺失或 ISO 8601 datetime 格式非法",
            )

        # 剂量 / 给药途径（可选）
        dosage = res.get("dosageInstruction") or []
        dose, route = self._extract_dosage(dosage)

        return OrderEvent(
            order_id=order_id,
            patient_pseudo_id=patient_pseudo_id,
            atc_code=atc_code,
            prescriber_qual=prescriber_qual,
            order_ts=order_ts,
            hospital_id=self.hospital_id,
            source_adapter=self.adapter_type,
            raw_payload=json.dumps(res, ensure_ascii=False)[:1024],
            dose=dose,
            route=route,
        )

    # ---- 字段提取 ----
    @staticmethod
    def _extract_subject_reference(subject: Any) -> str:
        if isinstance(subject, dict):
            ref = str(subject.get("reference", "")).strip()
        elif isinstance(subject, str):
            ref = subject.strip()
        else:
            return ""
        if "/" in ref:
            return ref.split("/")[-1]
        return ref

    def _extract_coding(self, codings: List[Dict[str, Any]]) -> str:
        """按 mapper.coding_priority 多源合并选最优 coding.code。

        主路径：按 priority 顺序遍历；
        Fallback：当 priority 全空时按 mapper.fallback_coding 遍历；
        最后 fallback：取 codings[0]。
        """
        if not codings:
            return ""
        # 1) 主路径：按优先级排序后取最优
        priority = self.field_mapper.coding_priority
        sorted_codings = sorted(
            (c for c in codings if isinstance(c, dict)),
            key=lambda c: _coding_priority_key(c, self.field_mapper)
            if _coding_priority_key(c, self.field_mapper) >= 0
            else 1_000_000,
        )
        for c in sorted_codings:
            if _is_fhir_coding_priority_match(c, priority):
                code = self._normalize_atc(c.get("code"))
                if code and OrderEvent.atc5_is_valid(code):
                    return code
        # 2) Fallback 编码系统（仅当 priority 内未命中时）
        for fb in self.field_mapper.fallback_coding:
            for c in codings:
                if not isinstance(c, dict):
                    continue
                sys_v = c.get("system") or ""
                if sys_v == fb or sys_v.endswith(fb) or fb.endswith(sys_v):
                    code = self._normalize_atc(c.get("code"))
                    if code and OrderEvent.atc5_is_valid(code):
                        return code
        # 3) 兜底：取第一个合法 ATC5
        for c in codings:
            if not isinstance(c, dict):
                continue
            code = self._normalize_atc(c.get("code"))
            if code and OrderEvent.atc5_is_valid(code):
                return code
        return ""

    def _extract_requester_qual(self, requester: Dict[str, Any]) -> str:
        # practitionerRole.code 优先
        role = requester.get("practitionerRole")
        if isinstance(role, dict):
            for c in role.get("coding") or []:
                if not isinstance(c, dict):
                    continue
                code = c.get("code") or c.get("display") or ""
                norm = self._normalize_qual(str(code))
                if norm in PRESCRIBER_QUAL_CODES:
                    return norm
        # display 字段兜底
        display = requester.get("display") or ""
        return self._normalize_qual(str(display))

    @staticmethod
    def _extract_dosage(dosage: List[Dict[str, Any]]) -> "tuple[Optional[str], Optional[str]]":
        if not dosage:
            return None, None
        first = dosage[0] if isinstance(dosage[0], dict) else {}
        dose: Optional[str] = None
        route: Optional[str] = None
        for dr in first.get("doseAndRate") or []:
            if isinstance(dr, dict):
                dq = dr.get("doseQuantity") or {}
                if isinstance(dq, dict) and dq.get("value") is not None:
                    dose = str(dq.get("value"))
                    if dq.get("unit"):
                        dose = f"{dose}{dq.get('unit')}"
                    break
        rt = first.get("route")
        if isinstance(rt, dict):
            for c in rt.get("coding") or []:
                if isinstance(c, dict) and c.get("code"):
                    route = str(c.get("code"))
                    break
            if not route:
                txt = rt.get("text")
                if txt:
                    route = str(txt)
        return dose, route

    @staticmethod
    def _parse_fhir_datetime(raw: Any) -> Optional[datetime]:
        if raw is None:
            return None
        s = str(raw).strip()
        if not s:
            return None
        from datetime import datetime as _dt

        parsed: Optional[datetime] = None
        try:
            if "T" in s:
                for fmt, truncate in (
                    ("%Y-%m-%dT%H:%M:%S.%f", 26),
                    ("%Y-%m-%dT%H:%M:%S", 19),
                    ("%Y-%m-%dT%H:%M", 16),
                    ("%Y-%m-%dT%H", 13),
                ):
                    try:
                        parsed = _dt.strptime(s[:truncate], fmt)
                        break
                    except ValueError:
                        continue
                if parsed is None and len(s) >= 10 and s[4] == "-" and s[7] == "-":
                    parsed = _dt.strptime(s[:10], "%Y-%m-%d")
            elif len(s) >= 10 and s[4] == "-" and s[7] == "-":
                parsed = _dt.strptime(s[:10], "%Y-%m-%d")
        except ValueError:
            return None
        if parsed is None:
            return None
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)

    # ---- push_alert ----
    def push_alert(self, order_id: str, alert: AlertPayload) -> bool:
        if self.config.dry_run_push:
            logger.info(
                "FHIR R4 push_alert dry-run hospital_id=%s order_id=%s decision=%s",
                self.hospital_id,
                order_id,
                alert.decision,
            )
            return True
        return False

    # ---- health / close ----
    def health(self) -> AdapterHealth:
        return AdapterHealth(
            available=self._healthy,
            latency_ms=0.0,
            last_check=datetime.now(tz=timezone.utc),
            detail=f"fhir_r4 source={self.config.source}",
        )

    def close(self) -> None:
        self._bundles = []
        self._cursor = 0
        self._healthy = False