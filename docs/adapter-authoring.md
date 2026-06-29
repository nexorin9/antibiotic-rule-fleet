# antibiotic-rule-fleet · 自定义 Adapter 指南

> 适用对象：成员医院信息科集成工程师 / Adapter 二次开发
> 当前内置 4 种 Adapter：`mock_his` / `hl7_v2` / `fhir_r4` / `sql_view`
> 反拟真：所有示例均使用 `<EXAMPLE_*>` 占位，禁止嵌入真实住院号 / 患者姓名 / 处方号

## 1. 为什么需要自定义 Adapter

牵头医院下发的规则包是 **协议无关** 的（DSL 定义 ATC5 + 三级目录 + 资格码），但每家成员医院的 HIS 对接方式不同：

| 医院 HIS 类型 | 推荐 Adapter | 协议 |
|--------------|-------------|------|
| 自研 / 老旧 LIS | `hl7_v2` | MLLP / 文件回放 |
| 互联网医院 / 区卫平台 | `fhir_r4` | HTTP + Bundle |
| 商用 HIS（SQL 后端） | `sql_view` | ODPS / 直连视图 |
| 内部 demo / 测试 | `mock_his` | JSONL 回放 |

如医院 HIS 不在内置 4 种之内，按本指南新增一个 Adapter 即可纳入统一拦截流。

## 2. 数据契约（agent 侧统一）

任何 Adapter 必须把 **异构 HIS 事件** 归一化成统一的 `OrderEvent` 数据结构（见 `apps/agent/antibiotic_rule_fleet_agent/adapters/base.py`）：

```python
@dataclass
class OrderEvent:
    order_id: str               # <EXAMPLE_ORDER_ID_NNNN>
    patient_pseudo_id: str      # <EXAMPLE_PATIENT_ID_NNNN>
    atc_code: str               # WHO ATC5，如 J01DB01
    prescriber_qual: str        # resident | attending | chief | infection_md
    order_ts: datetime          # tz-aware UTC
    hospital_id: str            # 成员医院标识
    raw: Optional[dict] = None  # 原始 payload（仅本地缓存，不上送中心）
```

## 3. 自定义 Adapter 模板（≥3 处必改）

将下列骨架复制为 `apps/agent/antibiotic_rule_fleet_agent/adapters/<your_type>.py`：

```python
"""
自定义 Adapter 骨架（请把 <your_type> 替换为实际名，如 oracle_view）
"""
from __future__ import annotations

from datetime import datetime
from typing import Callable, Optional

from .base import (
    AdapterHealth,
    AdapterParseError,
    HISAdapter,
    OrderEvent,
    OrderEventBatch,
)


class <YourType>Adapter(HISAdapter):
    """骨架：仅说明字段；真实实现需替换所有 pass。"""

    adapter_type = "<your_type>"  # 必须与 member_hospitals.json 中 adapter_type 对齐

    def __init__(self, config: dict):
        self.config = config
        # 建议字段：
        #   - endpoint: str / path: str
        #   - on_parse_failure: Callable[[str, Exception], None]
        #   - on_fetch_failure: Callable[[str, Exception], None]

    def fetch_orders_since(self, since: datetime) -> OrderEventBatch:
        # TODO: 拉取 since 之后的医嘱 / 处方
        # 单条解析失败 → 调 on_parse_failure(payload, exc) → continue
        # 整批失败   → 调 on_fetch_failure(endpoint, exc) → raise AdapterParseError
        raise NotImplementedError

    def push_alert(self, order_id: str, alert: dict) -> bool:
        # TODO: 把越权告警回写到 HIS（HL7 ACK / FHIR Flag / SQL 视图标记）
        # 失败时返回 False，由 daemon 写入 offline_queue.alert
        return True

    def health(self) -> AdapterHealth:
        # TODO: 探活 endpoint；超时 / 错误 → available=False
        return AdapterHealth(available=True, latency_ms=0.0, packet_loss=0.0)

    def close(self) -> None:
        # TODO: 关闭连接 / 释放资源
        pass
```

### 3 处必改位置

| 位置 | 必改原因 |
|------|----------|
| `__init__` | 注入配置（endpoint / 凭证 / 回调），不依赖全局变量 |
| `fetch_orders_since` | 失败必须回调 `on_parse_failure` / `on_fetch_failure`，否则 DLQ 无法收集 |
| `health` | 真实探活，否则调度器无法降级 |

## 4. 注册到 AdapterRegistry

修改 `apps/agent/antibiotic_rule_fleet_agent/adapters/registry.py`，加入一行：

```python
from .<your_type> import <YourType>Adapter

DEFAULT_REGISTRY.register("<your_type>", <YourType>Adapter)
```

并在 `apps/agent/antibiotic_rule_fleet_agent/adapters/__init__.py` 顶层 re-export。

## 5. 在 `seed/member_hospitals.json` 启用

```json
{
  "members": [
    {
      "hospital_id": "<EXAMPLE_MEMBER_007>",
      "name": "<EXAMPLE_MEMBER_007_NAME>",
      "adapter_type": "<your_type>",
      "adapter_config": {
        "endpoint": "<EXAMPLE_ENDPOINT_URL>"
      },
      "channel_priority": ["mqtt", "https", "offline_usb"]
    }
  ]
}
```

## 6. 字段映射版本化（与 Task #23 联动）

每个 Adapter 必须声明字段映射版本（SemVer）：

```python
class <YourType>Adapter(HISAdapter):
    field_map_version = "1.0.0"  # 字段映射 SemVer
```

中心下发规则包时调用 `checkCompatibility(pkg, memberAdapter)`：
- **major 不匹配** → 拒绝安装 + 自动化工单
- **minor 落后** → 告警但不阻塞
- **patch 落后** → 静默升级

更新字段映射时，记得同步修改 `field_map_version` 并写 `changelog.md`。

## 7. 测试样例（建议 ≥4 条）

放入 `apps/agent/tests/test_<your_type>_adapter.py`：

```python
def test_happy_<your_type>(...):
    """单条 / 多条 OrderEvent 解析正确。"""

def test_parse_failure_to_dlq(...):
    """单条解析失败 → on_parse_failure 回调 + 不阻塞整批。"""

def test_fetch_failure_to_dlq(...):
    """整批失败 → on_fetch_failure + 抛 AdapterParseError。"""

def test_health_unavailable(...):
    """endpoint 不可达 → AdapterHealth(available=False)。"""
```

## 8. 反拟真纪律（强制）

- ❌ 禁止在 Adapter 中硬编码真实 patient_id / order_id
- ❌ 禁止把真实药品名 / 批号 / 效期写入日志或 raw payload
- ✅ 默认 hospital_id / order_id / patient_pseudo_id 全部 `<EXAMPLE_*>`
- ✅ 测试用例需断言「无真实住院号」（参考 `test_gen_seed.py` 的反拟真检测）

## 9. 常见踩坑

| 现象 | 排查方向 |
|------|----------|
| DLQ 不断堆积 | 检查 `on_parse_failure` 是否被调用、回调是否抛异常吃掉 |
| `health()` 永远 True | endpoint 探活超时（建议 2s 内） |
| 字段映射 major 不匹配 | 中心 `field_map_version` 与 agent 实际不同步 |
| 时区错位 | 统一返回 tz-aware UTC datetime（不要返回 naive） |

## 10. 贡献流程

1. Fork → 新建分支 `feat/adapter-<your_type>`
2. 实现 Adapter + 测试（≥4 条用例）+ 更新 `member_hospitals.json` 示例
3. `python3 -m pytest apps/agent/tests/test_<your_type>_adapter.py -v`
4. PR 描述需附：字段映射表 / 反拟真纪律 / 探活策略