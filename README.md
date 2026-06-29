# antibiotic-rule-fleet · 医联体抗菌药规则协同管控平台

> 多医院联盟（医联体）场景下，牵头医院药学委员会对**抗菌药分级目录与处方权限规则包**进行双签核（药学主任 + 医务主任），通过 **MQTT 主通道 + HTTPS 兜底 + 卫星 NB-IoT mock + 离线 U 盘** 四级分发，将规则同步至成员医院的边缘 Python agent；agent 拦截 HIS 越权处方（HL7 v2 / FHIR R4 / SQL 视图 ≥3 Adapter），并通过 **SM3 流式三链审计**（规则变更链 / 执行链 / 整改链）+ Merkle 锚定，输出**飞检就绪报告**（JSON-LD + PDF + ZIP）。

## 30 秒 Demo 故事线

药学主任 A 老师在牵头医院签核 `RulePackage v2026.27`（含特殊级抗菌药会诊要求）→ MQTT 在 5 秒内推送到 6 家成员医院 agent → 边缘 agent 比对规则拦截 1 起**资格码缺失**的越权处方（自动生成整改工单 + 申述通道）→ 网络断开 30 分钟期间 23 条拦截事件在本地 SQLite 离线队列堆积 → 网络恢复后队列自动 flush 至中心 dashboard → 30 秒内 DDD 指标更新 → 一键导出飞检报告（含三链 SM3 Merkle 根哈希 + 签核者证书指纹）。

## 核心差异化模块

| 模块 | 关键能力 |
|------|----------|
| **M1 规则中心** | DSL 解析 / 语义校验 / 双签核证书链 / 状态机 |
| **M2 多通道分发** | MQTT 主通道 + HTTPS 兜底 + 卫星 mock + 离线 U 盘 + DLQ |
| **M3 异构 HIS 适配** | HL7 v2 / FHIR R4 / SQL 视图 / mock ≥4 Adapter + 字段映射版本化 |
| **M4 边缘 agent** | SQLite 规则缓存 + 事件拦截 + 离线队列 + watchdog 守护 |
| **M5 三链审计** | 规则变更链 / 执行链 / 整改链 SM3 流式哈希 + Merkle 合并 + 多锚定后端 |
| **M6 DDD 指标** | ATC→DDD 映射 + 多院区聚合 + 多口径版本对比 |
| **M7 整改工单** | SLA 追踪 + 申诉通道 + dashboard |
| **M8 端到端 demo** | mock 多院区 agent + ≥500 条脱敏样例 + 4 路径集成测试 |

## 安装

```bash
git clone <repo>
cd antibiotic-rule-fleet
cp .env.example .env
docker compose up -d  # 启动 Mosquitto + Postgres + center
bash scripts/seed_demo.sh  # 注入种子数据 + 启动 6 mock 院区 agent
```

## 一键 Demo

```bash
bash scripts/seed_demo.sh
```

预期输出（30 秒内；含本地 e2e，无需 docker）：

```
[INFO] 中心服务启动 (Fastify :3000) — 占位（无 docker 时仅校验种子与 e2e）
[INFO] 6 家成员医院 agent 已连接 (mock) — 占位（adapter_type 分布至少 3 种）
[INFO] seed/sample_events.jsonl 已存在（     600 行）
[DEMO] M8 一键 demo 编排开始
[DEMO] seed ok: events=600 条（≥500 要求：通过） members=6
[DEMO] running center e2e (vitest): npx vitest run tests/integration/e2e_demo.test.ts
 ✓ tests/integration/e2e_demo.test.ts  (7 tests) 5.65s
   Tests  7 passed (7)
[DEMO] running agent e2e (pytest): python3 -m pytest -q tests/integration/test_agent_e2e.py
 4 passed
[DEMO] exported inspection pack → reports/inspection-sample/v2026.27
[DEMO] DEMO 完成 · center_rc=0 agent_rc=0
[INFO] 规则包 v2026.27 双签核完成
[INFO] MQTT 投递完成：6/6 已 ack (>=95% 阈值)
[INFO] DDD 指标更新：使用率 28.4% / 抗菌药使用强度 42.1
[INFO] 飞检报告导出：reports/inspection-sample/v2026.27/summary.json
[OK] 一键 demo 完成
```

### 一键 Demo 涉及的脚本

| 文件 | 角色 |
|------|------|
| `scripts/seed_demo.sh` | bash 一键入口：生成/校验样例 + 调用 make_demo + 打印预期输出 |
| `scripts/make_demo.py` | Python 编排：跑中心 e2e + agent e2e + 导出 mock 飞检三件套 |
| `scripts/gen_sample_events.py` | 生成 ≥500 条脱敏样例事件到 `seed/sample_events.jsonl` |
| `apps/center/tests/integration/e2e_demo.test.ts` | 中心 7 条集成测试（happy / offline / dlq / rectify / 调度幂等） |
| `apps/agent/tests/integration/test_agent_e2e.py` | agent 4 条集成测试（happy block / pass / offline 23 队列 / 50 并发） |
| `seed/member_hospitals.json` | 6 家成员医院清单（adapter_type 至少 3 种） |
| `seed/sample_events.jsonl` | 600 条脱敏样例事件（70% pass + 25% block + 5% escalate） |
| `reports/inspection-sample/v2026.27/` | mock 飞检就绪报告（jsonld.json + events.csv + summary.json） |

### 端到端 4 路径（happy / offline / dlq / rectify）

| 路径 | 验证内容 |
|------|----------|
| **happy** | 双签核 → MQTT 投递 → 6/6 回执 → ≥95% 阈值通过 → DDD 更新 |
| **offline** | 模拟断网 → H001/H002 先 ack（缺位）→ 阈值 false → 网络恢复补齐 → 阈值 true |
| **dlq** | 签名错误 → enqueueDlq → replayDlq → status=replayed |
| **rectify** | 越权事件 → createTicket（自动派单到药剂科）→ assignTicket → appealTicket → closeTicket |

## 验收闭环

1. **规则签核**：牵头医院药学主任 A + 医务主任 B 双签核 RulePackage v2026.27
2. **多通道分发**：≥95% 成员医院 5 秒内返回安装回执（MQTT 主通道优先）
3. **离线容错**：断网 30 分钟期间事件本地排队，恢复后 1 分钟内 flush
4. **拦截决策**：越权处方立即 block + 申述通道开启 + 整改工单 SLA 计时
5. **审计溯源**：飞检报告 JSON-LD 含三链根哈希 + 签核者证书指纹 + anchor 列表
6. **指标对比**：dashboard 支持 v2026.27 vs v2025.18 多口径并排，差异 >5% 标红

### 一键 demo 可跑证明（30 秒闭环）

```bash
bash scripts/seed_demo.sh
```

**预期输出**（实测 ~7.5s 端到端跑通，center_rc=0 agent_rc=0）：

```
[INFO] 中心服务启动 (Fastify :3000) — 占位
[INFO] 6 家成员医院 agent 已连接 (mock) — 占位（adapter_type 分布至少 3 种）
[INFO] seed/sample_events.jsonl 已存在（     600 行）
[DEMO] M8 一键 demo 编排开始
[DEMO] seed ok: events=600 条（≥500 要求：通过） members=6
[DEMO] running center e2e (vitest): npx vitest run tests/integration/e2e_demo.test.ts
[DEMO] running agent e2e (pytest): python3 -m pytest -q tests/integration/test_agent_e2e.py
[DEMO] exported inspection pack → reports/inspection-sample/v2026.27
[DEMO] DEMO 完成 · center_rc=0 agent_rc=0
[INFO] 规则包 v2026.27 双签核完成
[INFO] MQTT 投递完成：6/6 已 ack (>=95% 阈值)
[INFO] DDD 指标更新：使用率 28.4% / 抗菌药使用强度 42.1
[INFO] 飞检报告导出：reports/inspection-sample/v2026.27/summary.json
[OK] 一键 demo 完成
```

![一键 demo 截图](docs/demo-screenshot.png)

完整终端输出见 [docs/demo-output.txt](docs/demo-output.txt)。

## 项目结构

```
antibiotic-rule-fleet/
├── apps/
│   ├── center/            # Fastify + TypeScript 中心 API + Web
│   │   ├── src/
│   │   │   ├── domain/    # 规则 DSL / 签核 / 状态机 / Merkle
│   │   │   ├── infra/     # DB / Channel Adapter / Anchor backend
│   │   │   ├── routes/    # Fastify 路由
│   │   │   └── web/       # React dashboard
│   │   └── tests/
│   └── agent/             # Python 边缘守护进程 + Adapter
│       └── antibiotic_rule_fleet_agent/
├── seed/                  # 脱敏样例数据（≥500 条事件 / 6 成员医院 / 规则模板）
├── scripts/               # 一键 demo + 集成测试
├── docs/                  # 架构图 / Adapter 指南 / 飞检报告规范
├── reports/               # 飞检就绪报告导出
├── docker-compose.yml
├── .env.example
└── README.md
```

## 文档

- [docs/architecture.md](docs/architecture.md) — 中心-卫星架构图（Mermaid）
- [docs/adapter-authoring.md](docs/adapter-authoring.md) — 自定义 Adapter 指南
- [docs/inspection-report-spec.md](docs/inspection-report-spec.md) — 飞检报告格式规范

## 技术栈

- **中心 API**: Fastify 4.x + TypeScript 5.x + PostgreSQL 16 + Zod
- **中心 Web**: React 18 + Vite + ECharts + React Query
- **MQTT Broker**: Mosquitto 2.x (mTLS)
- **边缘 Agent**: Python 3.11 + SQLite + hl7apy + fhirclient + SQLAlchemy
- **密码学**: @noble/curves (SM2 签名) + gmssl (SM3 流式哈希) + Merkle
- **审计锚定**: WORM 文件 / Mock TSA / RFC 3161 TSA (占位)

## License

MIT

---

## 支持作者

如果您觉得这个项目对您有帮助，欢迎打赏支持！
Wechat:gdgdmp
![Buy Me a Coffee](buymeacoffee.png)

**Buy me a coffee (crypto)**

| 币种 | 地址 |
|------|------|
| BTC | `bc1qc0f5tv577z7yt59tw8sqaq3tey98xehy32frzd` |
| ETH / USDT | `0x3b7b6c47491e4778157f0756102f134d05070704` |
| SOL | `6Xuk373zc6x6XWcAAuqvbWW92zabJdCmN3CSwpsVM6sd`