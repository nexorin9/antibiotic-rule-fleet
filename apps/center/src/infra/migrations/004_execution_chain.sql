-- antibiotic-rule-fleet · 执行链表（Task #29 · M5）
-- 表: execution_event
--   作用: 记录每个边缘 agent 的拦截事件（pass / block / escalate），
--         按 hospital_id 形成 SM3 流式哈希链，构成不可篡改审计轨迹。
--   链式算法: curr_hash = SM3(prev_hash + canonical(payload))
--   幂等: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
--
-- 与 execution-chain.ts (中心) 契约：
--   - ExecutionChainStore.append() 写入本表
--   - flushExecutionEvents(hospitalId, events[]) 批量归并（按 decision_ts 升序）
--   - verifyExecutionChain(hospitalId, since?) 校验本表指定 hospital 的链完整性
--   - chainRoot(hospitalId) = 该 hospital 最后一条 curr_hash；空 → 64 个 '0'
--
-- 与规则变更链（003_rule_change_chain.sql）差异：
--   - 主键维度是 (hospital_id, agent_id)，而非 pkg_id
--   - seq 在每 hospital_id 内独立计数（全局 BIGSERIAL 仅保证唯一性）
--   - 额外有 dedup_key（order_pseudo_id|agent_id|decision_ts）唯一约束
--
-- 与 agent 端 execution_chain.py 契约：
--   - agent 端 SQLite 表 execution_event 字段顺序与本表兼容
--   - agent 端在断网期间仅写本地；网络恢复后 flush 至中心，本表追加

CREATE TABLE IF NOT EXISTS execution_event (
  seq                  BIGSERIAL   PRIMARY KEY,                  -- 全局自增
  hospital_id          TEXT        NOT NULL,                      -- 成员医院 ID
  agent_id             TEXT        NOT NULL,                      -- agent 实例 ID
  order_pseudo_id      TEXT        NOT NULL,                      -- 脱敏医嘱 ID
  decision             TEXT        NOT NULL,                      -- pass / block / escalate
  severity             TEXT        NOT NULL,                      -- low / med / high
  atc5                 TEXT        NOT NULL,                      -- ATC5 编码（J01AA 等）
  prescriber_qual      TEXT        NOT NULL,                      -- 处方者资格码
  decision_ts          TIMESTAMPTZ NOT NULL,                      -- agent 决策时间（ISO8601）
  rule_id              TEXT,                                       -- 命中的规则 ID（pass / escalate 可空）
  reason               TEXT,                                       -- 阻断原因（pass 可空）
  metadata             JSONB       NOT NULL DEFAULT '{}'::jsonb,  -- 自由 metadata
  prev_hash            CHAR(64)    NOT NULL,                      -- 同一 hospital 内上一条 curr_hash
  curr_hash            CHAR(64)    NOT NULL,                      -- SM3(prev_hash + canonical(payload))
  received_at          TIMESTAMPTZ NOT NULL DEFAULT now(),        -- 中心接收时间
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_decision CHECK (decision IN ('pass', 'block', 'escalate')),
  CONSTRAINT chk_severity CHECK (severity IN ('low', 'med', 'high'))
);

-- 主索引：按 hospital_id + seq 升序获取链（典型查询模式）
CREATE INDEX IF NOT EXISTS idx_execution_event_hospital_seq
  ON execution_event (hospital_id, seq);

-- 辅助索引：按 hospital_id + decision_ts 审计回放 / 时间范围查询
CREATE INDEX IF NOT EXISTS idx_execution_event_hospital_ts
  ON execution_event (hospital_id, decision_ts DESC);

-- 辅助索引：按 decision 过滤（飞检报告常按决策分类）
CREATE INDEX IF NOT EXISTS idx_execution_event_decision
  ON execution_event (decision);

-- 辅助索引：按 atc5 过滤（DDD 计算）
CREATE INDEX IF NOT EXISTS idx_execution_event_atc5
  ON execution_event (atc5);

-- 去重约束：同一 hospital 内 (order_pseudo_id, agent_id, decision_ts) 唯一
-- 防止 agent 端重复 flush
CREATE UNIQUE INDEX IF NOT EXISTS uq_execution_event_dedup
  ON execution_event (hospital_id, order_pseudo_id, agent_id, decision_ts);
