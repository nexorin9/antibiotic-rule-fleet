#!/usr/bin/env python3
"""
antibiotic-rule-fleet · M8 · 统一 seed 数据集生成器

统一生成 4 份（+ 1 份 SQL schema）seed 数据，写入 seed/ 目录：
  - sample_events.jsonl       : ≥500 条脱敏医嘱/处方事件（70% pass + 25% block + 5% escalate）
  - member_hospitals.json     : 6 家成员医院清单（占位名称 + adapter_type + channel_priority）
  - rule_templates.json       : 三级目录模板（非限制/限制/特殊），对齐国卫办医发〔2017〕10 号占位
  - atc_ddd_map.json          : ≥20 条 ATC5 → DDD 映射，含 ddd_table_version 字段
  - view_schema.sql           : v_antibiotic_orders 视图占位定义

反拟真纪律：
  - 所有 order_id / patient_id 使用 <EXAMPLE_*_NNN> 占位
  - 不写真实药品商品名、批号、效期、住院号、患者姓名
  - 仅占位通用名（如 <PLACEHOLDER_GENERIC_NAME_*>）

用法：
  python scripts/gen_seed.py --all                                  # 生成全部
  python scripts/gen_seed.py sample_events --count 600              # 仅生成 events
  python scripts/gen_seed.py member_hospitals --hospitals 6         # 仅生成 hospitals
  python scripts/gen_seed.py rule_templates                         # 仅 templates
  python scripts/gen_seed.py atc_ddd_map                            # 仅 ddd map
  python scripts/gen_seed.py view_schema                            # 仅 view schema
  python scripts/gen_seed.py --all --out-dir ./seed                 # 自定义输出目录
"""

import argparse
import json
import sys
from pathlib import Path


# --------------------------------------------------------------------------- #
# Constants & pools                                                          #
# --------------------------------------------------------------------------- #

# 三级目录对应 ATC5 子集（与 templates.json / ddd_map.json 保持一致）
ATC_NON_RESTRICTED = [
    "J01AA01", "J01CA01", "J01CA04", "J01CE01",
    "J01DB01", "J01DC02", "J01EA01", "J01EB01",
    "J01FA01", "J01FA09",
]
ATC_RESTRICTED = [
    "J01CF02", "J01CR02", "J01DD01", "J01DD02",
    "J01DE01", "J01FF01", "J01GB01",
]
ATC_SPECIAL = ["J01DH02", "J01DH03", "J01DI01"]

# 全量池（含每个 ATC 的 tier 标注）
ATC_POOL = (
    [(atc, "non_restricted") for atc in ATC_NON_RESTRICTED]
    + [(atc, "restricted") for atc in ATC_RESTRICTED]
    + [(atc, "special") for atc in ATC_SPECIAL]
)

QUAL_POOL = ["resident", "attending", "infection_md", "no_qual"]


# --------------------------------------------------------------------------- #
# Generators                                                                 #
# --------------------------------------------------------------------------- #


def decide_event_type(atc5: str, qual: str) -> str:
    """根据 ATC 与资格码决定事件类型：pass / block / escalate。

    业务语义：
      - non_restricted + 任意有资格码（resident/attending/infection_md）→ pass
      - non_restricted + 无资格码（no_qual）→ block
      - restricted + resident 或 no_qual → block
      - restricted + attending / infection_md → pass
      - special + infection_md → pass
      - special + resident / attending → escalate
      - special + no_qual → block
    """
    tier = "non_restricted"
    if atc5 in set(ATC_RESTRICTED):
        tier = "restricted"
    elif atc5 in set(ATC_SPECIAL):
        tier = "special"

    if qual == "no_qual":
        # 任意 tier + 无资格码 → block
        return "block"
    if tier == "non_restricted":
        return "pass"
    if tier == "restricted":
        if qual == "resident":
            return "block"
        return "pass"
    # special: 仅 infection_md 通过；其他 → escalate
    if qual == "infection_md":
        return "pass"
    return "escalate"


# 目标分布 70% pass + 25% block + 5% escalate，按 100-event 周期分层抽样
# 每个 100 桶：70 pass / 25 block / 5 escalate；桶内再按业务逻辑选 ATC5 / qual
_TARGET_BUCKET_SIZE = 100
_TARGET_PASS_PER_BUCKET = 70
_TARGET_BLOCK_PER_BUCKET = 25
_TARGET_ESCALATE_PER_BUCKET = 5

# 桶内 pass 子分布：non_restricted 主导（50），restricted 次之（17），special 最小（3）
_PASS_SUBTYPES = (
    ["non_restricted"] * 50
    + ["restricted"] * 17
    + ["special"] * 3
)
# 桶内 block 子分布：
#   non_restricted + no_qual (10) → 8 block
#   restricted + resident/no_qual (14) → 14 block
#   special + no_qual (3) → 3 block
_BLOCK_SUBTYPES = (
    [("non_restricted", "no_qual")] * 8
    + [("restricted", "resident")] * 7
    + [("restricted", "no_qual")] * 7
    + [("special", "no_qual")] * 3
)
# 桶内 escalate 子分布：special + resident/attending (5)
_ESCALATE_SUBTYPES = (
    [("special", "resident")] * 3
    + [("special", "attending")] * 2
)


def _pick_atc5(tier: str, idx: int) -> str:
    pool = {
        "non_restricted": ATC_NON_RESTRICTED,
        "restricted": ATC_RESTRICTED,
        "special": ATC_SPECIAL,
    }[tier]
    return pool[idx % len(pool)]


def _pick_pass_attrs(bucket_pos: int) -> tuple[str, str]:
    tier = _PASS_SUBTYPES[bucket_pos % len(_PASS_SUBTYPES)]
    atc5 = _pick_atc5(tier, bucket_pos)
    # pass 对应的合法资格码
    if tier == "non_restricted":
        qual_pool = ["resident", "attending", "infection_md"]
    elif tier == "restricted":
        qual_pool = ["attending", "infection_md"]
    else:  # special
        qual_pool = ["infection_md"]
    qual = qual_pool[bucket_pos % len(qual_pool)]
    return atc5, qual


def _pick_block_attrs(bucket_pos: int) -> tuple[str, str]:
    tier, qual = _BLOCK_SUBTYPES[bucket_pos % len(_BLOCK_SUBTYPES)]
    atc5 = _pick_atc5(tier, bucket_pos)
    return atc5, qual


def _pick_escalate_attrs(bucket_pos: int) -> tuple[str, str]:
    tier, qual = _ESCALATE_SUBTYPES[bucket_pos % len(_ESCALATE_SUBTYPES)]
    atc5 = _pick_atc5(tier, bucket_pos)
    return atc5, qual


def make_event(idx: int, hospital_ids: list[str]) -> dict:
    """按 70/25/5 分层抽样生成单条事件；保持可复现的循环索引。"""
    bucket_pos = idx % _TARGET_BUCKET_SIZE
    bucket_start = (idx // _TARGET_BUCKET_SIZE) * _TARGET_BUCKET_SIZE

    if bucket_pos < _TARGET_PASS_PER_BUCKET:
        decision = "pass"
        atc5, qual = _pick_pass_attrs(bucket_start + bucket_pos)
    elif bucket_pos < _TARGET_PASS_PER_BUCKET + _TARGET_BLOCK_PER_BUCKET:
        decision = "block"
        atc5, qual = _pick_block_attrs(bucket_start + bucket_pos)
    else:
        decision = "escalate"
        atc5, qual = _pick_escalate_attrs(bucket_start + bucket_pos)

    hospital_id = hospital_ids[idx % len(hospital_ids)]
    day = (idx % 28) + 1
    hour = idx % 24
    minute = idx % 60
    ts = f"2026-06-{day:02d}T{hour:02d}:{minute:02d}:00+08:00"

    return {
        "event_id": f"ev-{idx:06d}",
        "order_id": f"<EXAMPLE_ORDER_ID_{idx:04d}>",
        "patient_pseudo_id": f"<EXAMPLE_PATIENT_ID_{idx:04d}>",
        "hospital_id": hospital_id,
        "atc5": atc5,
        "prescriber_qual": qual,
        "decision": decision,
        "order_ts": ts,
        "decision_ts": ts,
        "agent_id": f"arb-agent-{hospital_id}",
        "channel_in": "mock_his",
        "_doc": "脱敏示例事件。所有 ID 均为占位，禁止替换为真实标识。",
    }


def gen_sample_events(count: int, hospitals: int, out: Path) -> dict:
    """生成 ≥500 条脱敏医嘱/处方事件。

    使用 100-桶分层抽样，确保分布严格命中 70/25/5：
      - 每 100 桶：70 pass + 25 block + 5 escalate
      - 桶内按业务逻辑（ATC5 三级目录 + 处方医师资格码）分配 atc5 / qual
      - 整体对 count % 100 取整桶，剩余按比例补足
    """
    if count < 500:
        raise ValueError(f"--count must be >= 500 (per M8 spec), got {count}")

    hospital_ids = [f"H{n:03d}" for n in range(1, hospitals + 1)]

    n_pass = n_block = n_escalate = 0
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8") as f:
        for i in range(count):
            ev = make_event(i, hospital_ids)
            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
            if ev["decision"] == "pass":
                n_pass += 1
            elif ev["decision"] == "block":
                n_block += 1
            else:
                n_escalate += 1

    return {
        "wrote": count,
        "path": str(out),
        "pass": n_pass,
        "block": n_block,
        "escalate": n_escalate,
    }


def gen_member_hospitals(hospitals: int, out: Path) -> dict:
    """生成 6 家成员医院清单（含 tier_role + adapter_type + channel_priority）。"""
    # 牵头医院固定 1 家；其余 5 家轮转三种 adapter_type 以演示多协议
    templates = [
        {
            "tier_role": "lead",
            "name_zh": "示例县医院（牵头医院）",
            "adapter_type": "mock_his",
            "channel_priority": ["mqtt", "https", "satellite_mock", "offline_usb"],
        },
        {
            "tier_role": "member",
            "name_zh": "示例县中医院",
            "adapter_type": "hl7_v2",
            "channel_priority": ["mqtt", "https", "satellite_mock", "offline_usb"],
        },
        {
            "tier_role": "member",
            "name_zh": "示例县第二人民医院",
            "adapter_type": "fhir_r4",
            "channel_priority": ["mqtt", "https", "satellite_mock", "offline_usb"],
        },
        {
            "tier_role": "member",
            "name_zh": "示例区中心卫生院",
            "adapter_type": "sql_view",
            "channel_priority": ["https", "satellite_mock", "offline_usb", "mqtt"],
        },
        {
            "tier_role": "member",
            "name_zh": "示例社区卫生服务中心 A",
            "adapter_type": "mock_his",
            "channel_priority": ["mqtt", "https", "satellite_mock", "offline_usb"],
        },
        {
            "tier_role": "member",
            "name_zh": "示例社区卫生服务中心 B",
            "adapter_type": "mock_his",
            "channel_priority": ["satellite_mock", "mqtt", "https", "offline_usb"],
        },
    ]

    members = []
    for i in range(hospitals):
        tpl = templates[i % len(templates)]
        members.append({
            "hospital_id": f"H{i + 1:03d}",
            "name": tpl["name_zh"],
            "tier_role": tpl["tier_role"],
            "adapter_type": tpl["adapter_type"],
            "channel_priority": tpl["channel_priority"],
            "timezone": "Asia/Shanghai",
        })

    payload = {
        "_doc": "医联体成员医院清单（占位示例）。hospital_id / name 均为占位，禁止替换为真实机构代码或名称；adapter_type / channel_priority 用于编排时路由。",
        "schema_version": "v2026.10",
        "consortium_id": "EXAMPLE_CONSORTIUM_001",
        "members": members,
    }

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"wrote": len(members), "path": str(out)}


def gen_rule_templates(out: Path) -> dict:
    """生成三级目录占位模板（对齐国卫办医发〔2017〕10 号占位）。"""
    payload = {
        "_doc": "国卫办医发〔2017〕10 号《抗菌药物临床应用分级管理目录》占位模板。所有 ATC5 编码与药品通用名为占位示例，禁止替换为真实商品名、批号、效期或患者标识。本模板仅作为 build_rule_package 的种子输入，由牵头医院药学委员会在配置台复核后引用。",
        "template_ref": "guo-wei-ban-yi-fa-2017-10",
        "schema_version": "v2026.10",
        "tiers": [
            {
                "tier": "non_restricted",
                "label_zh": "非限制使用",
                "description": "临床医师可根据诊断与患者情况合理选用的一线抗菌药。",
                "min_qual_required": "resident",
                "min_qual_label_zh": "住院医师及以上",
            },
            {
                "tier": "restricted",
                "label_zh": "限制使用",
                "description": "严重感染、免疫低下或一线治疗失败时使用；需主治及以上医师开具。",
                "min_qual_required": "attending",
                "min_qual_label_zh": "主治医师及以上",
            },
            {
                "tier": "special",
                "label_zh": "特殊使用",
                "description": "二线特殊使用抗菌药或新上市品种，须由感染科专科医师会诊后开具；紧急情况下越级使用 24 小时内补办会诊。",
                "min_qual_required": "infection_md",
                "min_qual_label_zh": "感染科专科医师",
            },
        ],
        "sample_entries": [
            {
                "_note": "占位 ATC5 + 占位通用名，仅用于校验 DSL 解析 / 三层目录 / 资格码逻辑；真实分级目录以国卫办医发〔2017〕10 号原文为准。",
                "atc5": "J01CA00",
                "generic_name": "<PLACEHOLDER_GENERIC_NAME_NON_RESTRICTED>",
                "tier": "non_restricted",
                "allowed_quals": ["resident", "attending", "associate_chief", "chief", "infection_md"],
                "notes": "占位条目 · 非限制级示例",
            },
            {
                "_note": "占位 ATC5 + 占位通用名，仅用于 restricted 等级校验。",
                "atc5": "J01DD00",
                "generic_name": "<PLACEHOLDER_GENERIC_NAME_RESTRICTED>",
                "tier": "restricted",
                "allowed_quals": ["attending", "associate_chief", "chief", "infection_md"],
                "notes": "占位条目 · 限制级示例",
            },
            {
                "_note": "占位 ATC5 + 占位通用名，仅用于 special 等级校验。",
                "atc5": "J01DH00",
                "generic_name": "<PLACEHOLDER_GENERIC_NAME_SPECIAL>",
                "tier": "special",
                "allowed_quals": ["infection_md"],
                "notes": "占位条目 · 特殊级示例",
            },
        ],
        "review_checklist": [
            "确认三级目录覆盖院内当前在用抗菌药 ≥95%",
            "复核 special 级条目是否需要扩展资格码集合",
            "检查 DDD 表版本号（ddd_table_version）与集团统一定义一致",
            "如使用卫星 mock 通道：确认卫星 NB-IoT 设备电池电量与流量包充足",
        ],
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"wrote": 1, "path": str(out)}


def gen_atc_ddd_map(out: Path) -> dict:
    """生成 ≥20 条 ATC5 → DDD 映射，含 ddd_table_version 字段（多口径）。"""
    # v2025.18 baseline
    v2025_records = [
        {"atc5": "J01AA01", "generic_name_placeholder": "<EXAMPLE_ATC_001>", "tier": "non_restricted", "ddd_value": 1.0, "ddd_unit": "g", "grams_per_unit_day": 1.5},
        {"atc5": "J01CA01", "generic_name_placeholder": "<EXAMPLE_ATC_002>", "tier": "non_restricted", "ddd_value": 2.0, "ddd_unit": "g", "grams_per_unit_day": 3.0},
        {"atc5": "J01CA04", "generic_name_placeholder": "<EXAMPLE_ATC_003>", "tier": "non_restricted", "ddd_value": 3.0, "ddd_unit": "g", "grams_per_unit_day": 4.5},
        {"atc5": "J01CE01", "generic_name_placeholder": "<EXAMPLE_ATC_004>", "tier": "non_restricted", "ddd_value": 3.6, "ddd_unit": "g", "grams_per_unit_day": 5.4},
        {"atc5": "J01CF02", "generic_name_placeholder": "<EXAMPLE_ATC_005>", "tier": "restricted", "ddd_value": 2.0, "ddd_unit": "g", "grams_per_unit_day": 3.0},
        {"atc5": "J01CR02", "generic_name_placeholder": "<EXAMPLE_ATC_006>", "tier": "restricted", "ddd_value": 6.0, "ddd_unit": "g", "grams_per_unit_day": 9.0},
        {"atc5": "J01DB01", "generic_name_placeholder": "<EXAMPLE_ATC_007>", "tier": "non_restricted", "ddd_value": 4.0, "ddd_unit": "g", "grams_per_unit_day": 6.0},
        {"atc5": "J01DC02", "generic_name_placeholder": "<EXAMPLE_ATC_008>", "tier": "non_restricted", "ddd_value": 3.0, "ddd_unit": "g", "grams_per_unit_day": 4.5},
        {"atc5": "J01DD01", "generic_name_placeholder": "<EXAMPLE_ATC_009>", "tier": "restricted", "ddd_value": 4.0, "ddd_unit": "g", "grams_per_unit_day": 6.0},
        {"atc5": "J01DD02", "generic_name_placeholder": "<EXAMPLE_ATC_010>", "tier": "restricted", "ddd_value": 4.0, "ddd_unit": "g", "grams_per_unit_day": 6.0},
        {"atc5": "J01DE01", "generic_name_placeholder": "<EXAMPLE_ATC_011>", "tier": "restricted", "ddd_value": 4.0, "ddd_unit": "g", "grams_per_unit_day": 6.0},
        {"atc5": "J01DH02", "generic_name_placeholder": "<EXAMPLE_ATC_012>", "tier": "special", "ddd_value": 1.5, "ddd_unit": "g", "grams_per_unit_day": 2.25},
        {"atc5": "J01DH03", "generic_name_placeholder": "<EXAMPLE_ATC_013>", "tier": "special", "ddd_value": 0.6, "ddd_unit": "g", "grams_per_unit_day": 0.9},
        {"atc5": "J01DI01", "generic_name_placeholder": "<EXAMPLE_ATC_014>", "tier": "special", "ddd_value": 0.4, "ddd_unit": "g", "grams_per_unit_day": 0.6},
        {"atc5": "J01EA01", "generic_name_placeholder": "<EXAMPLE_ATC_015>", "tier": "non_restricted", "ddd_value": 1.2, "ddd_unit": "g", "grams_per_unit_day": 1.8},
        {"atc5": "J01EB01", "generic_name_placeholder": "<EXAMPLE_ATC_016>", "tier": "non_restricted", "ddd_value": 1.2, "ddd_unit": "g", "grams_per_unit_day": 1.8},
        {"atc5": "J01FA01", "generic_name_placeholder": "<EXAMPLE_ATC_017>", "tier": "non_restricted", "ddd_value": 1.0, "ddd_unit": "g", "grams_per_unit_day": 1.5},
        {"atc5": "J01FA09", "generic_name_placeholder": "<EXAMPLE_ATC_018>", "tier": "non_restricted", "ddd_value": 0.5, "ddd_unit": "g", "grams_per_unit_day": 0.75},
        {"atc5": "J01FF01", "generic_name_placeholder": "<EXAMPLE_ATC_019>", "tier": "restricted", "ddd_value": 1.4, "ddd_unit": "g", "grams_per_unit_day": 2.1},
        {"atc5": "J01GB01", "generic_name_placeholder": "<EXAMPLE_ATC_020>", "tier": "restricted", "ddd_value": 1.0, "ddd_unit": "g", "grams_per_unit_day": 1.5},
    ]
    # v2026.27 — 调整 ≥5% 的条目以演示口径版本对比
    v2026_records = []
    for rec in v2025_records:
        r = dict(rec)
        # 仅特定条目做 >5% 调整
        if rec["atc5"] == "J01CA01":
            r["ddd_value"] = 2.1   # 2.0 → 2.1
        elif rec["atc5"] == "J01CR02":
            r["ddd_value"] = 6.6   # 6.0 → 6.6
        elif rec["atc5"] == "J01DC02":
            r["ddd_value"] = 3.2   # 3.0 → 3.2
        elif rec["atc5"] == "J01DD01":
            r["ddd_value"] = 4.2   # 4.0 → 4.2
        elif rec["atc5"] == "J01DH03":
            r["ddd_value"] = 0.65  # 0.6 → 0.65
        elif rec["atc5"] == "J01FF01":
            r["ddd_value"] = 1.5   # 1.4 → 1.5
        v2026_records.append(r)

    payload = {
        "_doc": "ATC5 → DDD 映射占位表（对齐国卫办医发〔2017〕10 号与 WHO ATC/DDD Index 2026 占位）。所有 ATC5 编码、药品通用名、DDD 值均为占位示例，禁止替换为真实商品名、批号、效期或患者标识；真实 DDD 值以国家发布版本为准。",
        "ddd_table_versions": ["v2025.18", "v2026.27"],
        "current_version": "v2026.27",
        "maps": {
            "v2025.18": {
                "_note": "v2025.18 占位口径：示例 20 条 ATC5 编码 → DDD 值（单位 g/DDD 或 U/DDD）。",
                "records": v2025_records,
            },
            "v2026.27": {
                "_note": "v2026.27 占位口径：相对 v2025.18 调整 ≥5% 的条目以演示口径版本对比。",
                "records": v2026_records,
            },
        },
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"wrote": len(v2025_records), "path": str(out)}


def gen_view_schema(out: Path) -> dict:
    """生成 v_antibiotic_orders 视图占位定义。"""
    sql = """-- v_antibiotic_orders · 抗菌药医嘱视图（占位定义）
--
-- 本文件为占位 schema，由 SQLViewAdapter（apps/agent/.../adapters/sql_view.py）
-- 在 source="postgres" 时按 `SELECT ... FROM v_antibiotic_orders WHERE order_ts > :since`
-- 增量拉取。
--
-- 字段语义：
--   order_id            : 医嘱 / 处方唯一 ID（字符串，禁止真实批号 / 处方号）
--   patient_pseudo_id   : 患者脱敏 ID（SQLViewAdapter 输出前会再次 SM3 摘要）
--   atc_code            : ATC5 编码（^[A-Z]\\d{2}[A-Z]{2}\\d{2}$）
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
"""
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(sql, encoding="utf-8")
    return {"wrote": 1, "path": str(out)}


# --------------------------------------------------------------------------- #
# CLI                                                                        #
# --------------------------------------------------------------------------- #


GENERATORS = {
    "sample_events": ("生成 ≥500 条脱敏医嘱/处方事件", gen_sample_events, ["count", "hospitals"]),
    "member_hospitals": ("生成成员医院清单", gen_member_hospitals, ["hospitals"]),
    "rule_templates": ("生成三级目录模板", gen_rule_templates, []),
    "atc_ddd_map": ("生成 ATC → DDD 映射", gen_atc_ddd_map, []),
    "view_schema": ("生成视图 schema", gen_view_schema, []),
}


def build_argparser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="gen_seed",
        description="antibiotic-rule-fleet seed 数据集生成器（M8）",
    )
    p.add_argument("target", nargs="?", default="all",
                   choices=list(GENERATORS.keys()) + ["all"],
                   help="生成目标（默认 all）")
    p.add_argument("--all", action="store_true", help="生成全部 5 份数据集")
    p.add_argument("--out-dir", type=Path, default=Path("seed"),
                   help="输出目录（默认 ./seed）")
    p.add_argument("--count", type=int, default=600, help="sample_events 条数（默认 600）")
    p.add_argument("--hospitals", type=int, default=6, help="member_hospitals 家数（默认 6）")
    return p


def resolve_targets(args: argparse.Namespace) -> list[str]:
    if args.all or args.target == "all":
        return list(GENERATORS.keys())
    return [args.target]


def main() -> int:
    args = build_argparser().parse_args()

    out_dir: Path = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    targets = resolve_targets(args)
    results = []

    for tgt in targets:
        _desc, gen_fn, opts = GENERATORS[tgt]
        if tgt == "sample_events":
            r = gen_fn(args.count, args.hospitals, out_dir / "sample_events.jsonl")
        elif tgt == "member_hospitals":
            r = gen_member_hospitals(args.hospitals, out_dir / "member_hospitals.json")
        elif tgt == "rule_templates":
            r = gen_rule_templates(out_dir / "rule_templates.json")
        elif tgt == "atc_ddd_map":
            r = gen_atc_ddd_map(out_dir / "atc_ddd_map.json")
        elif tgt == "view_schema":
            r = gen_view_schema(out_dir / "view_schema.sql")
        else:
            continue
        results.append((tgt, r))

    print(f"[gen_seed] wrote {len(results)} dataset(s) to {out_dir}/")
    for tgt, r in results:
        extras = ""
        if "pass" in r:
            extras = f" pass={r['pass']} block={r['block']} escalate={r['escalate']}"
        print(f"  - {tgt}: {r['wrote']} entries → {r['path']}{extras}")
    return 0


if __name__ == "__main__":
    sys.exit(main())