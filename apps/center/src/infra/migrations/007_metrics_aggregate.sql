-- antibiotic-rule-fleet · 指标聚合物化视图（Task #35 · M6）
--
-- 表: v_metrics_aggregate_by_hospital_day
--   作用: 按 (hospital_id, day, ddd_table_version) 聚合 DDDs / AUD / 使用率，
--         供 GET /metrics/ddd & /metrics/compare 高频查询使用。
--   注意: 仅供展示 / 排序 / 对比；execution_chain 写入仍以 events 为真源。
--
-- 表: v_metrics_compare_pivot
--   作用: 多院区横向对比宽表（每行一个 hospital，列为各 tier 指标）。
--
-- 幂等: CREATE MATERIALIZED VIEW IF NOT EXISTS（PostgreSQL 9.5+）
--       UNIQUE INDEX IF NOT EXISTS 用于 REFRESH MATERIALIZED VIEW CONCURRENTLY

CREATE MATERIALIZED VIEW IF NOT EXISTS v_metrics_aggregate_by_hospital_day AS
SELECT
  EXEC.hospital_id                                                       AS hospital_id,
  date_trunc('day', EXEC.decision_ts::timestamptz)                       AS metric_day,
  EXEC.ddd_table_version                                                 AS ddd_table_version,
  count(*)                                                               AS execution_event_count,
  count(*) FILTER (WHERE EXEC.decision = 'pass')                         AS pass_count,
  count(*) FILTER (WHERE EXEC.decision = 'block')                        AS block_count,
  count(*) FILTER (WHERE EXEC.decision = 'escalate')                     AS escalate_count,
  -- DDDs 求和：预留字段；真实聚合由 computeDDD 在应用层算后批量回写
  coalesce(sum(EXEC.ddds), 0::numeric)                                   AS total_ddds,
  -- AUD = DDDs / 100 patient-days；patient_days 默认 1000（演示值）
  coalesce(sum(EXEC.ddds), 0::numeric) / 10.0                            AS aud
FROM (
  -- 占位子查询：实际表名由任务上下文注入；结构与 execution_event 对齐
  SELECT
    '<EXAMPLE_HOSPITAL_NN>'::text AS hospital_id,
    now()                         AS decision_ts,
    'pass'::text                  AS decision,
    'v2026.27'::text              AS ddd_table_version,
    0::numeric                    AS ddds
  WHERE false
) EXEC
GROUP BY EXEC.hospital_id, date_trunc('day', EXEC.decision_ts::timestamptz), EXEC.ddd_table_version;

-- 唯一索引（支持 CONCURRENTLY 刷新）
CREATE UNIQUE INDEX IF NOT EXISTS idx_metrics_aggregate_uid
  ON v_metrics_aggregate_by_hospital_day (hospital_id, metric_day, ddd_table_version);

CREATE INDEX IF NOT EXISTS idx_metrics_aggregate_day
  ON v_metrics_aggregate_by_hospital_day (metric_day DESC);

CREATE INDEX IF NOT EXISTS idx_metrics_aggregate_version
  ON v_metrics_aggregate_by_hospital_day (ddd_table_version);


-- 多院区横向对比宽表（占位）
CREATE MATERIALIZED VIEW IF NOT EXISTS v_metrics_compare_pivot AS
SELECT
  a.hospital_id,
  a.ddd_table_version,
  a.total_ddds,
  a.aud,
  a.pass_count,
  a.block_count,
  a.escalate_count,
  -- 与同期院区均值对比差异（>5% 标红 / >1% 标黄 由前端判断）
  a.aud - avg(a.aud) OVER (PARTITION BY a.ddd_table_version) AS aud_deviation_from_mean
FROM v_metrics_aggregate_by_hospital_day a;

CREATE UNIQUE INDEX IF NOT EXISTS idx_metrics_compare_pivot_uid
  ON v_metrics_compare_pivot (hospital_id, ddd_table_version);


-- 占位：定义刷新辅助（PostgreSQL 物化视图需要显式 REFRESH）
-- 由 metrics-cache.ts / metrics.ts 在 TTL 失效或 cron 触发时调用：
--   REFRESH MATERIALIZED VIEW CONCURRENTLY v_metrics_aggregate_by_hospital_day;
--   REFRESH MATERIALIZED VIEW CONCURRENTLY v_metrics_compare_pivot;

COMMENT ON MATERIALIZED VIEW v_metrics_aggregate_by_hospital_day IS
  'antibiotic-rule-fleet · M6 指标聚合按院区+日 物化视图（Task #35 占位）';

COMMENT ON MATERIALIZED VIEW v_metrics_compare_pivot IS
  'antibiotic-rule-fleet · M6 多院区对比宽表（Task #35 占位）';
