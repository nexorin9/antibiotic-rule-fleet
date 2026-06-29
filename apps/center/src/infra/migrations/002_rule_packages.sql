-- antibiotic-rule-fleet · 规则包指针表（Task #16 · M1）
-- 表: rule_packages
--   作用: 维护"规则包族 + 当前生效版本指针"
--         每个 pkg_id 对应一个族（同一族内多个版本由 rule_versions 承载）
--         current_version 指向 rule_versions 中当前生效的行
--   幂等: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
--
-- 设计动机:
--   rule_versions 是 append-only 历史流水; rule_packages 是"族索引" +
--   生效指针; 解耦后, build / distribute / rollback 各司其职.
--
-- 与 db.ts#PgStore.migrate() 的 inline SQL 同步; 本文件用于未来 psql 部署
-- 与 migrate.ts 自动扫描.

CREATE TABLE IF NOT EXISTS rule_packages (
  pkg_id              TEXT        PRIMARY KEY,       -- UUID v4
  current_version     TEXT        NOT NULL,          -- 指向 rule_versions.version
  template_ref        TEXT        NOT NULL,          -- 来源 template_ref
  ddd_table_version   TEXT        NOT NULL,
  source_seed_dir     TEXT,                          -- 加载时的 seed 目录(诊断用)
  first_sealed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_distributed_at TIMESTAMPTZ,
  retired_at          TIMESTAMPTZ,
  state               TEXT        NOT NULL DEFAULT 'active'  -- active / retired
);

CREATE INDEX IF NOT EXISTS idx_rule_packages_state            ON rule_packages (state);
CREATE INDEX IF NOT EXISTS idx_rule_packages_current_version  ON rule_packages (current_version);
CREATE INDEX IF NOT EXISTS idx_rule_packages_first_sealed_at  ON rule_packages (first_sealed_at DESC);
