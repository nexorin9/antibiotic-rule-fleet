-- antibiotic-rule-fleet · 规则变更链表（Task #28 · M5）
-- 表: rule_change_event
--   作用: 记录每个 RulePackage 的状态转换历史（draft → pharmacy_signed → ... → retired）
--         每条事件的 prev_hash + curr_hash 形成 SM3 流式哈希链，构成不可篡改审计轨迹
--   幂等: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
--
-- 与 rule-change-chain.ts (中心) 契约：
--   - RuleChangeChainStore.append() 写入本表
--   - verifyRuleChangeChain(pkg_id) 读取本表逐条校验
--   - chainRoot(pkg_id) = 最后一条 curr_hash；空表 → 64 个 '0'
--
-- 与 round-002 同源递进：表结构与 rule_change_event 概念保持一致

CREATE TABLE IF NOT EXISTS rule_change_event (
  seq                  BIGSERIAL   PRIMARY KEY,                  -- 单调递增（per pkg 也可通过 idx 排序）
  pkg_id               TEXT        NOT NULL,                      -- 规则包 UUID
  from_state           TEXT,                                       -- 起始状态；首条为 NULL
  to_state             TEXT        NOT NULL,                      -- 目标状态（draft / pharmacy_signed / ... / retired）
  signer_fingerprint   TEXT,                                       -- 签核者 SM3 指纹；系统自动转换时为 NULL
  actor                TEXT        NOT NULL DEFAULT '<SYSTEM>',   -- 操作者标识
  ts                   TIMESTAMPTZ NOT NULL DEFAULT now(),        -- 转换时间戳
  prev_hash            CHAR(64)    NOT NULL,                      -- 前一条 curr_hash（首条 = 64 个 '0'）
  curr_hash            CHAR(64)    NOT NULL,                      -- SM3(prev_hash + canonical(payload))
  metadata             JSONB       NOT NULL DEFAULT '{}'::jsonb,  -- 自由上下文（sealed_at / rollback_reason / distribution_id）
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 主索引：按 pkg_id + seq 升序获取链（典型查询模式）
CREATE INDEX IF NOT EXISTS idx_rule_change_event_pkg_seq
  ON rule_change_event (pkg_id, seq);

-- 辅助索引：按 pkg_id + ts 审计回放 / 时间范围查询
CREATE INDEX IF NOT EXISTS idx_rule_change_event_pkg_ts
  ON rule_change_event (pkg_id, ts DESC);

-- 辅助索引：按 to_state 过滤（飞检报告常按目标状态分类）
CREATE INDEX IF NOT EXISTS idx_rule_change_event_to_state
  ON rule_change_event (to_state);

-- 唯一约束：同一 pkg 内 seq 不可重复（防外部进程错误重写）
-- 注：seq 已是 BIGSERIAL PRIMARY KEY 全局唯一；此处不需要额外约束
