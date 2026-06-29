"""HIS Adapter 层（M3 · 异构 HIS 适配）。

为不同厂商 / 标准的医院信息系统（HIS）提供统一的 `OrderEvent` 拉取与告警回写接口，
并通过 `AdapterRegistry` 按成员医院清单解析到具体实现。

导出：
    - OrderEvent / OrderEventBatch / AdapterType
    - HISAdapter（抽象基类）
    - HL7v2Adapter / FHIRR4Adapter / SQLViewAdapter / MockHISAdapter
    - AdapterRegistry / resolve_adapter / list_supported_adapter_types
    - HL7v2Config / DEFAULT_FIELD_MAP / load_field_map_yaml / HL7v2FieldMap
"""

from .base import (
    ANTIBIOTIC_TIERS,
    PRESCRIBER_QUAL_CODES,
    AdapterHealth,
    AdapterType,
    AlertPayload,
    HISAdapter,
    OrderEvent,
    OrderEventBatch,
)
from .errors import (
    AdapterConfigError,
    AdapterFetchError,
    AdapterParseError,
    FHIRParseError,
)
from .registry import (
    AdapterRegistry,
    DEFAULT_REGISTRY,
    MemberHospital,
    list_supported_adapter_types,
    parse_member_hospitals,
    resolve_adapter,
)

__all__ = [
    # 枚举与数据契约
    "ANTIBIOTIC_TIERS",
    "PRESCRIBER_QUAL_CODES",
    "AdapterType",
    "OrderEvent",
    "OrderEventBatch",
    "AlertPayload",
    "AdapterHealth",
    # 错误
    "AdapterConfigError",
    "AdapterFetchError",
    "AdapterParseError",
    "FHIRParseError",
    # Adapter 接口与实现
    "HISAdapter",
    "HL7v2Adapter",
    "FHIRR4Adapter",
    "SQLViewAdapter",
    "MockHISAdapter",
    # Registry
    "AdapterRegistry",
    "DEFAULT_REGISTRY",
    "MemberHospital",
    "list_supported_adapter_types",
    "parse_member_hospitals",
    "resolve_adapter",
    # HL7 v2 工具
    "HL7v2Config",
    "DEFAULT_FIELD_MAP",
    "DEFAULT_FALLBACK_FIELD_MAP",
    "load_field_map_yaml",
    "HL7v2FieldMap",
]


# 延迟导入实现类，避免在只使用接口/registry 时加载第三方依赖
def __getattr__(name):
    if name in (
        "HL7v2Adapter",
        "HL7v2Config",
        "DEFAULT_FIELD_MAP",
        "DEFAULT_FALLBACK_FIELD_MAP",
        "load_field_map_yaml",
        "HL7v2FieldMap",
    ):
        from .hl7_v2 import (
            DEFAULT_FALLBACK_FIELD_MAP,
            DEFAULT_FIELD_MAP,
            HL7v2Adapter,
            HL7v2Config,
            HL7v2FieldMap,
            load_field_map_yaml,
        )
        return {
            "HL7v2Adapter": HL7v2Adapter,
            "HL7v2Config": HL7v2Config,
            "DEFAULT_FIELD_MAP": DEFAULT_FIELD_MAP,
            "DEFAULT_FALLBACK_FIELD_MAP": DEFAULT_FALLBACK_FIELD_MAP,
            "load_field_map_yaml": load_field_map_yaml,
            "HL7v2FieldMap": HL7v2FieldMap,
        }[name]
    if name == "FHIRR4Adapter":
        from .fhir_r4 import FHIRR4Adapter
        return FHIRR4Adapter
    if name == "SQLViewAdapter":
        from .sql_view import SQLViewAdapter
        return SQLViewAdapter
    if name == "MockHISAdapter":
        from .mock_his import MockHISAdapter
        return MockHISAdapter
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
