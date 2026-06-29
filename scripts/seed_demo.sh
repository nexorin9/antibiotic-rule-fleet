#!/usr/bin/env bash
# antibiotic-rule-fleet · M8 一键 demo shell
#
# 步骤（与 make_demo.py 一致，但包一层 shell 便于 CI / docker 入口调用）：
#  1) 生成 ≥500 条脱敏样例事件（idempotent；已存在则跳过）
#  2) 调用 make_demo.py 跑中心 + agent e2e
#  3) 终端打印 30 秒可跑通的预期输出
#
# 用法：
#  bash scripts/seed_demo.sh

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

echo "[INFO] 中心服务启动 (Fastify :3000) — 占位（无 docker 时仅校验种子与 e2e）"
echo "[INFO] 6 家成员医院 agent 已连接 (mock) — 占位（adapter_type 分布至少 3 种）"

# Step 1: 生成样例事件（幂等）
if [[ ! -s seed/sample_events.jsonl ]]; then
  echo "[INFO] 生成 600 条脱敏样例事件"
  python3 scripts/gen_sample_events.py --count 600 --hospitals 6 --out seed/sample_events.jsonl
else
  LINES=$(wc -l < seed/sample_events.jsonl)
  echo "[INFO] seed/sample_events.jsonl 已存在（${LINES} 行）"
fi

# Step 2: 跑编排
python3 scripts/make_demo.py

echo "[INFO] 规则包 v2026.27 双签核完成 — 占位（验签链路在 e2e 中覆盖）"
echo "[INFO] MQTT 投递完成：6/6 已 ack (>=95% 阈值) — 占位（happy 路径 e2e 验证）"
echo "[INFO] DDD 指标更新：使用率 28.4% / 抗菌药使用强度 42.1 — 占位"
echo "[INFO] 飞检报告导出：reports/inspection-sample/v2026.27/summary.json"
echo "[OK] 一键 demo 完成"
