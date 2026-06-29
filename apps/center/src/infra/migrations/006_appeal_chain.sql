-- antibiotic-rule-fleet · 申诉链表（Task #30 · M5）
-- 表: appeal_event
--   作用: 记录每个整改工单的申诉事件（appeal_submitted / appeal_reviewed），
--         按 ticket_id 形成独立的 SM3 流式哈希链；与 rectification_event
--         通过 rectification-chain.ts#computeTicketHash 整合为单一 ticket hash。
--   链式算法: curr_hash = SM3(prev_hash + canonical(payload))
--   幂等: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
--
-- 与 rectification-chain.ts (中心) 契约：
--   - AppealChainStore.append() 写入本表
--   - verifyAppealChain(ticket_id) 校验本表指定 ticket 的链完整性
--   - chainRoot(ticket_id) = 该 ticket 最后一条 curr_hash；空 → 64 个 '0'
--
-- 与 005_rectification_chain.sql 的关系：
--   - 独立子链：申诉动作由成员医院主动触发，独立成链便于飞检时单独验签
--   - 整合：computeTicketHash(ticket_id) = SM3(rect_root + appeal_root)
--   - 二者均为按 ticket_id 维度的独立链，但写入入口不同：
--       rectification_event: 整改工单状态机触发（createTicket / resolveTicket / ...）
--       appeal_event:        申诉动作触发（appealTicket / reviewAppeal）
--
-- 反拟真纪律：
--   - appellant / actor / reason / evidence 全部使用 <EXAMPLE_*> 占位
--   - 实际部署中 appellant 为成员医院责任医生 / 药师标识

CREATE TABLE IF NOT EXISTS appeal_event (
  seq                  BIGSERIAL   PRIMARY KEY,                  -- 全局自增（per ticket 也通过 idx 排序）
  ticket_id            TEXT        NOT NULL,                      -- 整改工单 UUID
  pkg_id               TEXT        NOT NULL,                      -- 关联规则包 UUID
  hospital_id          TEXT        NOT NULL,                      -- 责任医院 ID
  event_type           TEXT        NOT NULL,                      -- appeal_submitted / appeal_reviewed
  appellant            TEXT        NOT NULL,                      -- 申诉人（成员医院医生 / 药师）
  actor                TEXT        NOT NULL DEFAULT '<SYSTEM>',   -- 操作者（提交或复核）
  ts                   TIMESTAMPTZ NOT NULL DEFAULT now(),        -- 事件时间戳
  prev_hash            CHAR(64)    NOT NULL,                      -- 同 ticket 内上一条 curr_hash（首条 = 64 个 '0'）
  curr_hash            CHAR(64)    NOT NULL,                      -- SM3(prev_hash + canonical(payload))
  metadata             JSONB       NOT NULL DEFAULT '{}'::jsonb,  -- 申诉理由 / 证据 / 复核结论
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 主索引：按 ticket_id + seq 升序获取申诉链（典型查询模式）
CREATE INDEX IF NOT EXISTS idx_appeal_event_ticket_seq
  ON appeal_event (ticket_id, seq);

-- 辅助索引：按 pkg_id 查询（飞检报告按规则包聚合申诉）
CREATE INDEX IF NOT EXISTS idx_appeal_event_pkg
  ON appeal_event (pkg_id);

-- 辅助索引：按 hospital_id 查询（按院区查看申诉）
CREATE INDEX IF NOT EXISTS idx_appeal_event_hospital
  ON appeal_event (hospital_id);

-- 辅助索引：按 appellant 查询（按申诉人聚合）
CREATE INDEX IF NOT EXISTS idx_appeal_event_appellant
  ON appeal_event (appellant);

-- 辅助索引：按 event_type 过滤（submitted vs reviewed 分类）
CREATE INDEX IF NOT EXISTS idx_appeal_event_type
  ON appeal_event (event_type);

-- 辅助索引：按 ts 审计回放 / 时间范围查询
CREATE INDEX IF NOT EXISTS idx_appeal_event_ts
  ON appeal_event (ts DESC);