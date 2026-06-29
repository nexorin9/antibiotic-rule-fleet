# antibiotic-rule-fleet · 中心-卫星架构图

> 适用对象：牵头医院信息科 / 成员医院信息科 / 监管评审方
> 文档版本：v2026.27（与 `seed/atc_ddd_map.json` 的 `current_version` 对齐）
> 反拟真：所有 hospital_id / patient_pseudo_id 均为 `<EXAMPLE_*>` 占位

## 1. 总体分层

平台采用 **「一个牵头医院中心 + N 家成员医院边缘 agent」** 的中心-卫星拓扑，中心侧负责规则签核与分发，边缘侧负责本地拦截与离线容错。

```mermaid
flowchart TB
    subgraph LEAD["牵头医院（Lead Hospital）"]
        direction TB
        C_WEB["中心 Web (React + Vite + ECharts)<br/>MetricsDashboard / RectificationBoard"]
        C_API["中心 API (Fastify + TS)<br/>:3000<br/>rule-packages / distributions / dlq / metrics / tickets / inspection"]
        C_DOMAIN["中心域 (apps/center/src/domain)<br/>rule-dsl · signer · merkle · rectification · metrics · dlq"]
        C_INFRA["中心基础设施<br/>Postgres 16 · Mosquitto (mTLS) · WORM/TSA 锚定"]
        C_WEB --> C_API
        C_API --> C_DOMAIN
        C_DOMAIN --> C_INFRA
    end

    subgraph SAT["卫星成员医院 × N（默认 6）"]
        direction TB
        A_DASH["本地 dashboard (Flask)<br/>药剂科可见 · :5001"]
        A_AGENT["agent 守护进程 (Python 3.11)<br/>interceptor · event_capture · watchdog"]
        A_CACHE["本地 SQLite 缓存<br/>rule_packages · execution_event · offline_queue"]
        A_ADAPTER["HIS Adapter 适配层<br/>HL7 v2 / FHIR R4 / SQL 视图 / mock"]
        A_DASH --> A_AGENT
        A_AGENT --> A_CACHE
        A_AGENT --> A_ADAPTER
    end

    REG["卫健委 / 飞行检查方<br/>审计取证"]
    CONS["药学委员会 / 医务科<br/>双签核"]

    CONS -->|"RulePackage v2026.27<br/>双签核 (SM2)|"| C_API
    C_API -->|"MQTT 主通道 (mTLS)<br/>HTTPS 兜底<br/>卫星 NB-IoT mock<br/>离线 U 盘 tar.gz"| A_AGENT
    A_AGENT -->|"拦截回执 / 越权告警<br/>MQTT publish"| C_API
    C_API -->|"飞检报告三件套<br/>JSON-LD + PDF + ZIP"| REG

    style LEAD fill:#e3f2fd
    style SAT fill:#fff3e0
    style REG fill:#fce4ec
    style CONS fill:#f3e5f5
```

## 2. 规则包签核 → 多通道分发（happy path 时序）

```mermaid
sequenceDiagram
    autonumber
    participant P as 药学主任
    participant M as 医务主任
    participant Center as 中心 API
    participant DB as Postgres
    participant MQTT as Mosquitto
    participant Agent as 成员医院 agent
    participant HIS as 成员医院 HIS

    P->>Center: POST /api/v1/rule-packages (DSL draft)
    Center->>Center: parseRuleDSL + validateSemantics
    Center->>Center: SM3 流式哈希 + pharmacy_sign
    M->>Center: POST /api/v1/rule-packages/:id/sign (medical)
    Center->>Center: medical_sign → sealed state
    Center->>DB: INSERT rule_packages (state=sealed)
    Center->>Center: scheduleDistribution (并发 ≥8)
    Center->>MQTT: publish topics/rule-package/:hospitalId
    MQTT->>Agent: push rule_package payload
    Agent->>Agent: verify_and_install (SM2 验签)
    Agent->>HIS: HL7/FHIR/SQL 拦截启动
    Agent->>Center: POST /api/v1/distribution/:id/ack
    Center->>DB: UPDATE acks (acked=1)
    Center-->>Center: ackSummary ≥95% 阈值通过
```

## 3. 四路径覆盖（happy / offline / dlq / rectify）

```mermaid
flowchart LR
    subgraph HAPPY["① happy path"]
        H1["双签核"] --> H2["MQTT 投递"] --> H3["6/6 回执"] --> H4["DDD 更新"]
    end

    subgraph OFFLINE["② offline path"]
        O1["断网模拟"] --> O2["H001/H002 ack<br/>H003-H006 缺位"] --> O3["阈值 false"] --> O4["网络恢复<br/>H003-H006 补齐"] --> O5["阈值 true"]
    end

    subgraph DLQ["③ DLQ path"]
        D1["签名错误"] --> D2["enqueueDlq<br/>(SIGNATURE_INVALID)"] --> D3["replayDlq"] --> D4["status=replayed"]
    end

    subgraph RECT["④ rectify path"]
        R1["越权事件"] --> R2["createTicket<br/>自动派单药剂科"] --> R3["assignTicket"] --> R4["appealTicket"] --> R5["closeTicket"]
    end

    style HAPPY fill:#c8e6c9
    style OFFLINE fill:#fff9c4
    style DLQ fill:#ffccbc
    style RECT fill:#e1bee7
```

## 4. 数据契约最小集（与 `seed/` 对齐）

| 字段 | 含义 | 反拟真占位 |
|------|------|----------|
| `hospital_id` | 牵头 / 成员医院标识 | `<EXAMPLE_HOSPITAL_ID>` / `H001`–`H006` |
| `patient_pseudo_id` | 患者脱敏 ID | `<EXAMPLE_PATIENT_ID_NNNN>` |
| `order_id` | 医嘱 / 处方单 ID | `<EXAMPLE_ORDER_ID_NNNN>` |
| `atc_code` | WHO ATC5 编码 | `J01DB01` / `J01CA00` 等占位 |
| `prescriber_qual` | 开方者资格码 | `resident` / `attending` / `chief` / `infection_md` |
| `pkg_id` | 规则包 UUID v7 | `<EXAMPLE_PKG_UUID>` |
| `audit_root` | 三链 Merkle 根 | `<EXAMPLE_MERKLE_AUDIT_ROOT>` |

## 5. 部署拓扑（Docker Compose 简化）

```mermaid
flowchart LR
    subgraph DC["docker-compose.yml"]
        DC_MQ["mosquitto:2.x<br/>:1883 mTLS"]
        DC_PG["postgres:16<br/>:5432"]
        DC_API["center-api<br/>Fastify :3000"]
        DC_WEB["center-web<br/>React :5173"]
        DC_AG["agent × 6<br/>Python :5001"]
    end

    DC_WEB --> DC_API
    DC_API --> DC_PG
    DC_API --> DC_MQ
    DC_AG --> DC_MQ
    DC_AG -.->|"HTTPS fallback"| DC_API

    style DC fill:#e8eaf6
```

## 6. 不在架构内的事项（避免范围蔓延）

- 不做真实诊疗指引（仅做规则拦截 / 审计 / 整改工单流转）
- 不做病房级临床路径推荐（属 CDSS 模块，非本平台范围）
- 不替医院做最终决策（所有越权事件由人工 + 整改流程闭环）
- 不联网上传患者原始数据（仅上传 SM3 摘要 + 脱敏 ID）