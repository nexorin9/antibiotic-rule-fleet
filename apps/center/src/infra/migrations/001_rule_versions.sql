-- antibiotic-rule-fleet · 规则版本持久化（Task #16 · M1）
-- 表: rule_versions
--   作用: 每个 RulePackage 的所有历史版本（含回滚）写入此表
--         当前生效版本由 rule_packages.current_version_id 指针指向
--   幂等: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
--
-- 与 db.ts#PgStore.migrate() 的 inline SQL 同步；本文件用于：
--   1) 未来手动 psql 部署
--   2) migrate.ts 自动扫描 *.sql 文件执行
--   3) PgStore.migrate() 中等价 SQL 保持一致

CREATE TABLE IF NOT EXISTS rule_versions (
  pkg_id              TEXT        NOT NULL,
  version             TEXT        NOT NULL,
  ddd_table_version   TEXT        NOT NULL,
  state               TEXT        NOT NULL,         -- sealed / distributing / retired / ...
  dsl_json            JSONB       NOT NULL,         -- 完整 RulePackage payload
  package_hash_sm3    TEXT,                         -- signer.ts 计算的 SM3 摘要
  prev_version        TEXT,                         -- v2026.27 指向 v2026.26（按 version 字符串）
  rollback_of         TEXT,                         -- 本次为回滚时，指向被回滚版本
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          TEXT        NOT NULL DEFAULT '<SYSTEM_MIGRATION>',
  PRIMARY KEY (pkg_id, version)
);

CREATE INDEX IF NOT EXISTS idx_rule_versions_pkg_id      ON rule_versions (pkg_id);
CREATE INDEX IF NOT EXISTS idx_rule_versions_created_at  ON rule_versions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rule_versions_state       ON rule_versions (state);
