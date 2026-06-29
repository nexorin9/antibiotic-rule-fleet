"""HISAdapter 接口与 OrderEvent 数据契约。

设计要点：
- 仅暴露 `fetch_orders_since(ts)` 与 `push_alert(order_id, alert)` 两个核心方法，
  屏蔽 HL7 v2 / FHIR R4 / SQL 视图 / mock 等异构实现差异；
- 字段值采用项目级枚举（ANTIBIOTIC_TIERS / PRESCRIBER_QUAL_CODES）与
  中心端 rule-dsl.ts 保持一致（kebab ↔ snake 已统一为 snake_case）；
- 解析失败抛 AdapterParseError，拉取失败抛 AdapterFetchError，便于上
  层（interceptor / DLQ）分别入队到 adapter_dlq 的不同 reason 桶；
- `push_alert` 在 mock / dry-run 模式下默认仅写本地回执队列，不直连 HIS；
  真实 HIS 通道由各 Adapter 子类实现。
"""
from __future__ import annotations

import abc
from dataclasses import dataclass, field
from datetime import datetime
from typing import Iterable, List, Literal, Optional

# ---- 项目级枚举（与 center/apps/center/src/domain/rule-dsl.ts 对齐） ----
ANTIBIOTIC_TIERS: tuple[str, ...] = ("non_restricted", "restricted", "special")
PRESCRIBER_QUAL_CODES: tuple[str, ...] = (
    "resident",
    "attending",
    "associate_chief",
    "chief",
    "infection_md",
)
# 允许的 AdapterType 字符串（与 member_hospitals.json 的 adapter_type 字段对齐）。
AdapterType = Literal["hl7_v2", "fhir_r4", "sql_view", "mock_his"]


@dataclass(frozen=True)
class OrderEvent:
    """归一化后的抗菌药相关医嘱 / 处方事件。

    所有字段为项目内必填（fetch_orders_since 已做合法性校验，调用方无需再校验）。
    patient_pseudo_id 为脱敏占位（不允许出现真实住院号 / 身份证号 / 姓名）。
    """

    order_id: str
    patient_pseudo_id: str
    atc_code: str
    prescriber_qual: str
    order_ts: datetime
    hospital_id: str
    # 原始 payload / 来源标注，用于 DLQ 留痕与调试
    source_adapter: str = ""
    raw_payload: Optional[str] = None
    # 可选：剂量、频次、给药途径（不影响核心拦截，预留扩展）
    dose: Optional[str] = None
    route: Optional[str] = None

    def validate(self) -> None:
        """轻量校验：仅在调试 / 测试入口调用，生产路径依赖 fetch 阶段校验。"""
        import re

        if not re.match(r"^[A-Z]\d{2}[A-Z]{2}\d{2}$", self.atc_code):
            raise ValueError(f"atc_code 非法：{self.atc_code!r}")
        if self.prescriber_qual not in PRESCRIBER_QUAL_CODES:
            raise ValueError(f"prescriber_qual 非法：{self.prescriber_qual!r}")

    @staticmethod
    def atc5_is_valid(atc: str) -> bool:
        """ATC5 编码格式校验（^[A-Z]\d{2}[A-Z]{2}\d{2}$）。"""
        import re

        return bool(re.match(r"^[A-Z]\d{2}[A-Z]{2}\d{2}$", atc or ""))


@dataclass
class AlertPayload:
    """回写 HIS 的告警 / 拦截事件 payload（push_alert 接口契约）。"""

    order_id: str
    decision: Literal["pass", "block", "escalate"]
    severity: Literal["low", "med", "high"] = "low"
    rule_id: Optional[str] = None
    reason: str = ""
    actor: Optional[str] = None
    extra: dict = field(default_factory=dict)


@dataclass
class OrderEventBatch:
    """fetch 阶段的批结果：含本次拉取窗口的 events + 下一游标。"""

    events: List[OrderEvent]
    next_since: datetime
    truncated: bool = False  # 当上游分页硬上限触发截断时为 True


class HISAdapter(abc.ABC):
    """HIS Adapter 抽象基类。

    各实现（HL7v2 / FHIR R4 / SQL View / Mock）需实现：
      - fetch_orders_since(ts) -> OrderEventBatch
      - push_alert(order_id, alert) -> None（best-effort；失败仅记录，不抛）
      - health() -> AdapterHealth（轻量心跳探测）
      - close()   -> None（释放连接 / 文件句柄等）
    """

    #: 子类需覆盖：当前 Adapter 的类型标签（与 member_hospitals.json 对齐）。
    adapter_type: AdapterType = "mock_his"  # 默认占位；子类显式覆盖

    def __init__(
        self,
        hospital_id: str,
        *,
        fetch_limit: int = 500,
        timeout_s: float = 5.0,
    ) -> None:
        self.hospital_id = hospital_id
        self.fetch_limit = max(1, min(int(fetch_limit), 5000))
        self.timeout_s = max(0.1, float(timeout_s))

    # ---- 抽象方法 ----
    @abc.abstractmethod
    def fetch_orders_since(self, since: datetime) -> OrderEventBatch:
        """拉取 from `since` 起的新增医嘱 / 处方事件，返回批结果。"""

    @abc.abstractmethod
    def push_alert(self, order_id: str, alert: AlertPayload) -> bool:
        """回写告警到 HIS；返回 True 表示已成功送达，False 表示失败但已记录。"""

    @abc.abstractmethod
    def health(self) -> "AdapterHealth":
        """轻量健康检查（不抛异常）。"""

    @abc.abstractmethod
    def close(self) -> None:
        """释放资源（连接池 / 文件句柄 / 临时表）。"""

    # ---- 通用辅助 ----
    @staticmethod
    def _normalize_qual(raw: Optional[str]) -> str:
        """从 HIS 原生编码归一到 PRESCRIBER_QUAL_CODES。

        常见 HIS 编码：01=住院医师 / 02=主治 / 03=副主任 / 04=主任 / 05=感染科专科。
        未识别码原样保留，由后续校验环节报错以便 DLQ 留痕。
        """
        if raw is None:
            return ""
        s = str(raw).strip().lower()
        if s in PRESCRIBER_QUAL_CODES:
            return s
        alias_map = {
            "01": "resident",
            "02": "attending",
            "03": "associate_chief",
            "04": "chief",
            "05": "infection_md",
            "住院医师": "resident",
            "主治医师": "attending",
            "副主任医师": "associate_chief",
            "主任医师": "chief",
            "感染科": "infection_md",
            "infection": "infection_md",
        }
        return alias_map.get(s, s)

    @staticmethod
    def _normalize_atc(raw: Optional[str]) -> str:
        """ATC 编码归一：去空白、转大写。"""
        if raw is None:
            return ""
        return str(raw).strip().upper()


@dataclass
class AdapterHealth:
    """Adapter 健康状态（轻量探活）。"""

    available: bool
    latency_ms: float = 0.0
    last_check: Optional[datetime] = None
    detail: str = ""

    def as_dict(self) -> dict:
        return {
            "available": self.available,
            "latency_ms": round(self.latency_ms, 2),
            "last_check": self.last_check.isoformat() if self.last_check else None,
            "detail": self.detail,
        }


def iter_events_safe(adapter: HISAdapter, since: datetime) -> Iterable[OrderEvent]:
    """便捷工具：fetch_orders_since 的 Generator 包装，自动捕获异常并 yield 空。

    仅用于调试 / 演示；生产路径应直接捕获 AdapterFetchError / AdapterParseError
    并交由 DLQ 处理。
    """
    try:
        batch = adapter.fetch_orders_since(since)
        yield from batch.events
    except (AdapterFetchError, AdapterParseError):
        return