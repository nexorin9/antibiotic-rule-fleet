-- v_antibiotic_orders · 抗菌药医嘱视图（占位定义）
--
-- 本文件为占位 schema，由 SQLViewAdapter（apps/agent/.../adapters/sql_view.py）
-- 在 source="postgres" 时按 `SELECT ... FROM v_antibiotic_orders WHERE order_ts > :since`
-- 增量拉取。
--
-- 字段语义：
--   order_id            : 医嘱 / 处方唯一 ID（字符串，禁止真实批号 / 处方号）
--   patient_pseudo_id   : 患者脱敏 ID（SQLViewAdapter 输出前会再次 SM3 摘要）
--   atc_code            : ATC5 编码（^[A-Z]\d{2}[A-Z]{2}\d{2}$）
--   prescriber_qual     : 处方医师资格码（resident/attending/associate_chief/chief/infection_md
--                         或 HIS 原生编码 01-05；Adapter 内 _normalize_qual 归一）
--   order_ts            : 医嘱开立时间（timestamptz，建议带时区）
--
-- 索引建议：
--   - (order_ts)        : 增量拉取主索引
--   - (order_id) UNIQUE : 行级幂等
--   - (patient_pseudo_id): 审计追溯（可选）
--
-- 反拟真纪律：本视图实际行由 mock_his 或脚本 gen_seed.py 注入占位数据，
-- 不含真实患者姓名 / 身份证号 / 处方号。

-- ============================================================================
-- 视图定义（占位；生产部署需替换为真实 HIS schema 适配的视图）
-- ============================================================================
CREATE OR REPLACE VIEW v_antibiotic_orders AS
SELECT
    order_id::text             AS order_id,
    patient_pseudo_id::text    AS patient_pseudo_id,
    atc_code::text             AS atc_code,
    prescriber_qual::text      AS prescriber_qual,
    order_ts::timestamptz      AS order_ts
FROM antibiotic_orders_base
WHERE
    -- 仅暴露非作废 / 未删除的医嘱；占位条件，生产按院内规则调整
    order_ts IS NOT NULL
    AND atc_code ~ '^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$';

COMMENT ON VIEW v_antibiotic_orders IS
    '抗菌药医嘱占位视图（agent SQLViewAdapter 数据源）；本视图在生产环境需对接院内 HIS 数据库，字段语义与 Adapter 契约保持一致。';

-- ============================================================================
-- 基础表占位（生产替换为真实 HIS 表）
-- ============================================================================
CREATE TABLE IF NOT EXISTS antibiotic_orders_base (
    order_id            TEXT PRIMARY KEY,
    patient_pseudo_id   TEXT        NOT NULL,
    atc_code            TEXT        NOT NULL,
    prescriber_qual     TEXT        NOT NULL,
    order_ts            TIMESTAMPTZ NOT NULL,
    -- 审计字段（Adapter 不直接读取）
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 索引：增量拉取主路径
CREATE INDEX IF NOT EXISTS idx_antibiotic_orders_base_order_ts
    ON antibiotic_orders_base (order_ts);

CREATE INDEX IF NOT EXISTS idx_antibiotic_orders_base_atc
    ON antibiotic_orders_base (atc_code);

CREATE INDEX IF NOT EXISTS idx_antibiotic_orders_base_patient
    ON antibiotic_orders_base (patient_pseudo_id);

-- ============================================================================
-- 占位种子数据（仅用于本地 / 单测；生产用 gen_seed.py 或对接真实 HIS）
-- ============================================================================
INSERT INTO antibiotic_orders_base
    (order_id, patient_pseudo_id, atc_code, prescriber_qual, order_ts)
VALUES
    ('SQL-0001', '<PAT_001>', 'J01CA00', 'attending',    '2026-06-29 08:00:00+00'),
    ('SQL-0002', '<PAT_002>', 'J01DH00', 'infection_md', '2026-06-29 08:05:00+00'),
    ('SQL-0003', '<PAT_003>', 'J01FA09', 'chief',        '2026-06-29 08:10:00+00')
ON CONFLICT (order_id) DO NOTHING;

-- ============================================================================
-- Adapter 配置参考（apps/agent/.../adapters/sql_view.py → SQLViewConfig）
-- ============================================================================
-- source              = 'postgres'（生产）/ 'memory'（demo / 单测）
-- connection_url      = postgresql+psycopg://user:pwd@host:5432/dbname
-- view_name           = v_antibiotic_orders
-- pool_size           = 5        -- QueuePool 核心连接数
-- max_overflow        = 10       -- 超出 pool_size 的临时连接
-- pool_timeout_s      = 5.0      -- 获取连接等待超时
-- salt                = <从 env 注入，禁明文> -- patient_id_hash 输入盐
-- retry_attempts      = 3        -- 拉取失败重试次数
-- retry_base_ms       = 200      -- 指数退避基数 (200ms / 400ms / 800ms)
