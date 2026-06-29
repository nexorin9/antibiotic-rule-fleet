"""Adapter Registry。

按 member_hospitals.json 中每家医院的 `adapter_type` 字段解析到具体 Adapter 实现。

支持格式：
- "hl7_v2"   → HL7v2Adapter（默认 memory source）
- "fhir_r4"  → FHIRR4Adapter（默认 memory source）
- "sql_view" → SQLViewAdapter（默认 memory source）
- "mock_his" → MockHISAdapter（demo / 集成测试）

可扩展：
- 注册自定义 AdapterType → class 映射表（registry.register）。
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Type

from .base import HISAdapter, AdapterType
from .errors import AdapterConfigError

logger = logging.getLogger(__name__)


# ---- 默认 AdapterType -> class 映射 ----
def _hl7_v2_class():
    from .hl7_v2 import HL7v2Adapter
    return HL7v2Adapter


def _fhir_r4_class():
    from .fhir_r4 import FHIRR4Adapter
    return FHIRR4Adapter


def _sql_view_class():
    from .sql_view import SQLViewAdapter
    return SQLViewAdapter


def _mock_his_class():
    from .mock_his import MockHISAdapter
    return MockHISAdapter


_DEFAULT_REGISTRY: Dict[AdapterType, Type[HISAdapter]] = {
    "hl7_v2": _hl7_v2_class(),
    "fhir_r4": _fhir_r4_class(),
    "sql_view": _sql_view_class(),
    "mock_his": _mock_his_class(),
}


@dataclass
class MemberHospital:
    """单家成员医院解析后的最小契约。

    字段命名与 seed/member_hospitals.json 对齐。
    """

    hospital_id: str
    name: str
    adapter_type: str
    channel_priority: List[str] = None  # type: ignore
    # 各 Adapter 专属配置（透传给构造）
    adapter_config: Dict[str, Any] = None  # type: ignore

    def __post_init__(self) -> None:
        if self.channel_priority is None:
            self.channel_priority = ["mqtt", "https", "satellite_mock", "offline_usb"]
        if self.adapter_config is None:
            self.adapter_config = {}


class AdapterRegistry:
    """Adapter 注册表 + 工厂方法。"""

    def __init__(
        self,
        custom_map: Optional[Dict[str, Type[HISAdapter]]] = None,
    ) -> None:
        self._map: Dict[str, Type[HISAdapter]] = dict(_DEFAULT_REGISTRY)
        if custom_map:
            self._map.update(custom_map)

    def register(self, adapter_type: str, cls: Type[HISAdapter]) -> None:
        if not isinstance(adapter_type, str) or not adapter_type:
            raise AdapterConfigError(
                f"adapter_type 必须为非空字符串：{adapter_type!r}"
            )
        if not isinstance(cls, type) or not issubclass(cls, HISAdapter):
            raise AdapterConfigError(
                f"cls 必须为 HISAdapter 子类：{cls!r}"
            )
        self._map[adapter_type] = cls

    def list_supported(self) -> List[str]:
        return sorted(self._map.keys())

    def resolve(self, hospital: MemberHospital) -> HISAdapter:
        """根据 hospital.adapter_type 解析并构造 Adapter 实例。"""
        if hospital.adapter_type not in self._map:
            raise AdapterConfigError(
                f"未知 adapter_type：{hospital.adapter_type!r}（已注册：{self.list_supported()}）"
            )
        cls = self._map[hospital.adapter_type]
        # 透传 adapter_config 作为 kwargs
        try:
            return cls(hospital.hospital_id, **hospital.adapter_config)
        except TypeError as exc:
            raise AdapterConfigError(
                f"Adapter 构造失败（adapter_type={hospital.adapter_type}）：{exc}"
            ) from exc


# ---- 顶层便捷函数 ----
DEFAULT_REGISTRY = AdapterRegistry()


def resolve_adapter(hospital: MemberHospital, registry: Optional[AdapterRegistry] = None) -> HISAdapter:
    """按 MemberHospital 配置解析 Adapter 实例。"""
    reg = registry or DEFAULT_REGISTRY
    return reg.resolve(hospital)


def list_supported_adapter_types(registry: Optional[AdapterRegistry] = None) -> List[str]:
    """返回当前 Registry 支持的 adapter_type 列表。"""
    reg = registry or DEFAULT_REGISTRY
    return reg.list_supported()


def parse_member_hospitals(rows: List[Dict[str, Any]]) -> List[MemberHospital]:
    """将 seed/member_hospitals.json 原始 rows 解析为 MemberHospital 列表。"""
    out: List[MemberHospital] = []
    seen: set[str] = set()
    for i, r in enumerate(rows):
        if not isinstance(r, dict):
            raise AdapterConfigError(f"member_hospitals[{i}] 非字典：{type(r).__name__}")
        hid = str(r.get("hospital_id") or "").strip()
        if not hid:
            raise AdapterConfigError(f"member_hospitals[{i}].hospital_id 缺失")
        if hid in seen:
            raise AdapterConfigError(f"member_hospitals[{i}] 重复 hospital_id：{hid}")
        seen.add(hid)
        atype = str(r.get("adapter_type") or "").strip()
        if not atype:
            raise AdapterConfigError(
                f"member_hospitals[{i}].adapter_type 缺失（hospital_id={hid}）"
            )
        out.append(
            MemberHospital(
                hospital_id=hid,
                name=str(r.get("name") or hid),
                adapter_type=atype,
                channel_priority=list(r.get("channel_priority") or []),
                adapter_config=dict(r.get("adapter_config") or {}),
            )
        )
    return out