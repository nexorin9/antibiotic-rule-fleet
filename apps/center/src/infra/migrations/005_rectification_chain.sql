-- antibiotic-rule-fleet · 整改链表（Task #30 · M5）
-- 表: rectification_event
--   作用: 记录每个整改工单的全生命周期事件（created / assigned / resolved /
--         closed / reopened），按 ticket_id 形成 SM3 流式哈希链。
--         注：申诉事件写入独立的 appeal_event 表（006_appeal_chain.sql），
--         二者通过 rectification-chain.ts#computeTicketHash 整合。
--   链式算法: curr_hash = SM3(prev_hash + canonical(payload))
--   幂等: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
--
-- 与 rectification-chain.ts (中心) 契约：
--   - RectificationChainStore.append() 写入本表
--   - verifyRectificationChain(ticket_id) 校验本表指定 ticket 的链完整性
--   - chainRoot(ticket_id) = 该 ticket 最后一条 curr_hash；空 → 64 个 '0'
--
-- 与 rectification.ts (工单域) 关系：
--   - rectification.ts 是工单状态机的语义门面（store + state machine + SLA）
--   - rectification-chain.ts 是审计链门面（hash + integrity）
--   - 业务操作（createTicket / assignTicket / resolveTicket / closeTicket /
--     reopenTicket）由 rectification.ts 触发，调用 auditStore.appendRectification
--     写入审计总线；本表是按 ticket_id 维度的专用链，便于工单级 hash 查询
--
-- 与 round-002 同源递进：表结构与 rule_change_event / execution_event 概念一致

CREATE TABLE IF NOT EXISTS rectification_event (
  seq                  BIGSERIAL   PRIMARY KEY,                  -- 全局自增（per ticket 也通过 idx 排序）
  ticket_id            TEXT        NOT NULL,                      -- 整改工单 UUID
  pkg_id               TEXT        NOT NULL,                      -- 关联规则包 UUID（飞检报告分组依据）
  hospital_id          TEXT        NOT NULL,                      -- 责任医院 ID
  event_type           TEXT        NOT NULL,                      -- created / assigned / resolved / closed / reopened
  actor                TEXT        NOT NULL DEFAULT '<SYSTEM>',   -- 操作者标识
  ts                   TIMESTAMPTZ NOT NULL DEFAULT now(),        -- 事件时间戳
  prev_hash            CHAR(64)    NOT NULL,                      -- 同 ticket 内上一条 curr_hash
  curr_hash            CHAR(64)    NOT NULL,                      -- SM3(prev_hash + canonical(payload))
  metadata             JSONB       NOT NULL DEFAULT '{}'::jsonb,  -- 自由 metadata（assignee / resolution_note / reason 等）
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 主索引：按 ticket_id + seq 升序获取链（典型查询模式）
CREATE INDEX IF NOT EXISTS idx_rectification_event_ticket_seq
  ON rectification_event (ticket_id, seq);

-- 辅助索引：按 pkg_id 查询（飞检报告按规则包聚合）
CREATE INDEX IF NOT EXISTS idx_rectification_event_pkg
  ON rectification_event (pkg_id);

-- 辅助索引：按 hospital_id 查询（按院区分组）
CREATE INDEX IF NOT EXISTS idx_rectification_event_hospital
  ON rectification_event (hospital_id);

-- 辅助索引：按 event_type 过滤（飞检报告按事件类型分类）
CREATE INDEX IF NOT EXISTS idx_rectification_event_type
  ON rectification_event (event_type);

-- 辅助索引：按 ts 审计回放 / 时间范围查询
CREATE INDEX IF NOT EXISTS idx_rectification_event_ts
  ON rectification_event (ts DESC);

-- ticket_id + seq 在同 ticket 内不可重复（防外部进程错误重写）
-- 注：seq 已是 BIGSERIAL PRIMARY KEY 全局唯一；此处不重复约束