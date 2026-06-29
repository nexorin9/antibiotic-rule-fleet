# antibiotic-rule-fleet · 飞检就绪报告格式规范

> 适用对象：飞检 / 卫健委评审 / 内审审计员
> 输出格式：**JSON-LD + PDF + ZIP 三件套**（与 `apps/center/src/domain/inspection-pack.ts` 对齐）
> 反拟真：所有示例均使用 `<EXAMPLE_*>` 占位

## 1. 为什么是三件套

| 格式 | 受众 | 用途 |
|------|------|------|
| **JSON-LD** | 自动化审计 / 监管平台 | 机器可读，三链根哈希 + 锚定记录可独立验签 |
| **PDF** | 评审组 / 飞行检查员 | 人读，封面 + 摘要 + 三链详情 + 整改清单 |
| **ZIP** | 监管取证 / 长期归档 | 含三链原始 `events.csv` + SHA256SUMS 自校验 |

## 2. 导出触发方式

```bash
# 方式 1：HTTP API
curl -sS http://<center-host>:3000/api/v1/inspection/<pkg_id>?format=zip \
     -o inspection_pack_<pkg_id>.zip

# 方式 2：CLI（来自 scripts/inspection-pack.ts）
npx tsx scripts/inspection-pack.ts --pkg <pkg_id> --out reports/inspection-sample/

# 方式 3：一键 demo（占位版，4 路径均可导出）
bash scripts/seed_demo.sh  # 输出 reports/inspection-sample/v2026.27/
```

## 3. 三件套目录结构

```
inspection_pack_<pkg_id>_<timestamp>.zip
├── manifest.json              # 三件套清单 + 生成时间 + audit_root
├── jsonld.json                # JSON-LD（@context + @graph）
├── inspection.pdf             # 人读版（含封面 + 三链详情）
├── events.csv                 # 三链原始事件（UTF-8 BOM，Excel 可直开）
├── chain_anchors.json         # WORM / TSA 锚定记录
├── rule_package.json          # 规则包原始 payload
├── signer_certs.json          # 双签核者证书指纹
└── SHA256SUMS                 # 所有文件 SHA256 自校验清单
```

## 4. JSON-LD schema（核心字段）

```json
{
  "@context": {
    "arb": "https://arb.example/schema/",
    "schema": "https://schema.org/",
    "sec": "https://w3id.org/security#"
  },
  "@id": "arb:inspection-pack:<EXAMPLE_PKG_UUID>",
  "@type": "arb:InspectionPack",
  "rule_package": {
    "@type": "arb:RulePackage",
    "pkg_id": "<EXAMPLE_PKG_UUID>",
    "version": "v2026.27",
    "template_ref": "guo-wei-ban-yi-fa-2017-10",
    "ddd_table_version": "v2026.27",
    "state": "sealed",
    "sealed_at": "<ISO_TIMESTAMP>"
  },
  "signer_certs": [
    {
      "@type": "arb:SignerCert",
      "role": "pharmacy_director",
      "sm3_fingerprint": "<EXAMPLE_SM3_FINGERPRINT_PHARMACY>",
      "sm2_pubkey_fingerprint": "<EXAMPLE_SM2_PUBKEY_PHARMACY>",
      "signed_at": "<ISO_TIMESTAMP>"
    },
    {
      "@type": "arb:SignerCert",
      "role": "medical_director",
      "sm3_fingerprint": "<EXAMPLE_SM3_FINGERPRINT_MEDICAL>",
      "sm2_pubkey_fingerprint": "<EXAMPLE_SM2_PUBKEY_MEDICAL>",
      "signed_at": "<ISO_TIMESTAMP>"
    }
  ],
  "three_chain_audit": {
    "@type": "arb:ThreeChainAudit",
    "rule_change_chain": {
      "root_hash": "<EXAMPLE_SM3_ROOT_RULE_CHANGE>",
      "n_events": 12
    },
    "execution_chain": {
      "root_hash": "<EXAMPLE_SM3_ROOT_EXECUTION>",
      "n_events": 523
    },
    "rectification_chain": {
      "root_hash": "<EXAMPLE_SM3_ROOT_RECTIFICATION>",
      "n_events": 8
    },
    "audit_root": "<EXAMPLE_MERKLE_AUDIT_ROOT>"
  },
  "anchors": [
    {
      "@type": "arb:AnchorRecord",
      "backend": "mock_tsa",
      "anchor_id": "<EXAMPLE_ANCHOR_001>",
      "audit_root": "<EXAMPLE_MERKLE_AUDIT_ROOT>",
      "timestamp": "<ISO_TIMESTAMP>",
      "nonce": "<EXAMPLE_NONCE>"
    }
  ],
  "rectification_summary": {
    "total_tickets": 8,
    "by_state": {
      "open": 1, "assigned": 2, "resolved": 3, "appealed": 1, "closed": 1
    },
    "sla_breached": 2
  }
}
```

## 5. PDF 模板（极简实现说明）

| 页 | 内容 |
|----|------|
| 1 | 封面：牵头医院 / 规则包版本 / 双签核者 / 生成时间 |
| 2 | 摘要：M1-M8 模块状态 + 三链根哈希 + 锚定列表 |
| 3 | 规则包详情：分级目录 + 资格码 + ATC5 计数 |
| 4-5 | 三链事件流（每链 1-2 页，含 prev_hash → curr_hash 摘要） |
| 6 | 整改工单列表（按责任科室 / 状态 / SLA） |
| 7 | 申诉记录 + 复核结论 |
| 8 | SHA256SUMS 自校验页 |

字体：Helvetica（内置）；中文按 2 字符宽度估算换行；不嵌入外部字体以保持包体积可控。

## 6. SHA256SUMS 自校验（ZIP 内）

```
<sha256>  jsonld.json
<sha256>  inspection.pdf
<sha256>  events.csv
<sha256>  chain_anchors.json
<sha256>  rule_package.json
<sha256>  signer_certs.json
<sha256>  manifest.json
```

审计员可离线校验：

```bash
sha256sum -c SHA256SUMS
```

任一文件被篡改 → `FAILED` 即识别。

## 7. 与三链审计联动（M5）

每份报告的 `audit_root` 由三链根哈希 Merkle 合并而成：

```
audit_root = SM3(
  SM3(rule_change_root + execution_root),
  SM3(rectification_root + rectification_root)  # 奇数复制语义
)
```

校验流程（审计员本地）：

1. 解压 ZIP → `inspection_pack_<pkg_id>_<ts>/`
2. 读 `events.csv` → 重算三链根哈希（`SM3` 流式）
3. Merkle 合并 → 应等于 `jsonld.json` 中的 `audit_root`
4. 校验签名 → 双签核者证书指纹与 `signer_certs.json` 一致
5. 校验锚定 → `chain_anchors.json` 的 `audit_root` 应等于 JSON-LD 中的 `audit_root`
6. `sha256sum -c SHA256SUMS` → 全 OK

## 8. mock vs 真实导出

| 场景 | 入口 | 输出位置 |
|------|------|----------|
| **mock**（一键 demo 占位） | `bash scripts/seed_demo.sh` | `reports/inspection-sample/v2026.27/{summary.json,events.csv,jsonld.json}` |
| **真实**（生产导出） | `GET /api/v1/inspection/<pkg_id>?format=zip` 或 `tsx scripts/inspection-pack.ts` | `inspection_pack_<pkg_id>_<ts>.zip` |

mock 与真实的核心差异：

| 维度 | mock | 真实 |
|------|------|------|
| 三链根哈希 | `<EXAMPLE_SM3_ROOT_*>` 占位 | 实际 SM3 流式计算 |
| 锚定记录 | 缺失 | 含 WORM / TSA 真实锚定 |
| PDF 渲染 | 占位（无图片） | 含签字印章占位 + 整改清单表格 |
| events.csv | 仅 sample_events 转 CSV | 三链完整事件流（≥500 条） |

## 9. 反拟真纪律（强制）

- ❌ 禁止在示例 / 测试 / mock 中嵌入真实 patient_id / order_id
- ❌ 禁止把真实药品名 / 批号 / 效期写入 PDF 或 JSON-LD
- ✅ 默认所有 ID 全部 `<EXAMPLE_*>` 占位
- ✅ `gen_seed.py` 单测已断言：禁止出现 `^\d{15,18}$` 形态的真实住院号
- ✅ `inspection-pack.ts` 测试断言：JSON-LD + PDF + ZIP 三件套全部 `<EXAMPLE_*>` 占位

## 10. 评审员常见问题 Q&A

| 问题 | 答复 |
|------|------|
| 三链根哈希如何验签？ | 审计员本地重算 events.csv 三链根哈希 → Merkle 合并 → 比对 `audit_root` |
| 锚定记录可信度？ | WORM 后端写一次读多次文件 + 校验和；mock_tsa / rfc3161_tsa 占位（待接入真实 TSA） |
| 申诉留痕在哪？ | 申诉独立成 `appeal_event` 链，整工单 hash = SM3(整工单链 + 申诉链) |
| 越权处方怎么追溯？ | events.csv 中 `execution_chain` 含 order_pseudo_id → 整改工单 `rectification_chain` |
| 多口径对比？ | `inspection-pack` 同一事件流可在 `v2026.27` / `v2025.18` 两套 DDD 口径下重算，差异 >5% 标红 |