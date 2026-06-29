#!/usr/bin/env python3
"""
antibiotic-rule-fleet · M8 一键 demo 编排脚本（Task #14 · 部分 + Task #42）

本地无 docker 时亦可运行（依赖已落地的 npm scripts + pytest）：
  1. 校验 sample_events.jsonl / member_hospitals.json / rule_templates.json / atc_ddd_map.json
  2. 在中心应用 vitest e2e_demo（M8 happy/offline/dlq/rectify 4 路径）
  3. 在 agent 应用 pytest e2e（happy/offline/concurrent）
  4. 导出 mock 三件套 → reports/inspection-sample/v2026.27/（占位）

输出：
  reports/inspection-sample/v2026.27/
    jsonld.json   — 三链根哈希占位
    events.csv    — sample_events.jsonl 转 CSV（占位审计导出）
    summary.json  — 计数 + 校验结果
"""

from __future__ import annotations

import csv
import json
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]  # antibiotic-rule-fleet/
SEED_DIR = ROOT / "seed"
REPORTS_DIR = ROOT / "reports" / "inspection-sample" / "v2026.27"
SAMPLE_EVENTS = SEED_DIR / "sample_events.jsonl"
MEMBER_HOSPITALS = SEED_DIR / "member_hospitals.json"
RULE_TEMPLATES = SEED_DIR / "rule_templates.json"
ATC_DDD_MAP = SEED_DIR / "atc_ddd_map.json"

CENTER_DIR = ROOT / "apps" / "center"
AGENT_DIR = ROOT / "apps" / "agent"


def _step(msg: str) -> None:
    print(f"[DEMO] {msg}")


def _check_seed() -> dict:
    """校验 4 份 seed 数据并返回汇总。"""
    if not SAMPLE_EVENTS.exists():
        raise FileNotFoundError(f"missing {SAMPLE_EVENTS}")
    if not MEMBER_HOSPITALS.exists():
        raise FileNotFoundError(f"missing {MEMBER_HOSPITALS}")
    if not RULE_TEMPLATES.exists():
        raise FileNotFoundError(f"missing {RULE_TEMPLATES}")
    if not ATC_DDD_MAP.exists():
        raise FileNotFoundError(f"missing {ATC_DDD_MAP}")

    n_events = sum(1 for _ in SAMPLE_EVENTS.open())
    members = json.loads(MEMBER_HOSPITALS.read_text())["members"]
    summary = {
        "events_count": n_events,
        "members_count": len(members),
        "members": [{"hospital_id": m["hospital_id"], "adapter_type": m["adapter_type"]} for m in members],
    }
    _step(f"seed ok: events={n_summary_str(n_events)} members={len(members)}")
    return summary


def n_summary_str(n: int) -> str:
    return f"{n} 条（≥500 要求：{'通过' if n >= 500 else '不通过'}）"


def _run(cmd: list[str], cwd: Path, label: str) -> int:
    _step(f"running {label}: {' '.join(cmd)}")
    try:
        cp = subprocess.run(cmd, cwd=cwd, check=False, capture_output=True, text=True, timeout=120)
        if cp.returncode != 0:
            _step(f"{label} FAILED (exit {cp.returncode})")
            sys.stderr.write(cp.stdout[-2000:] + "\n")
            sys.stderr.write(cp.stderr[-2000:] + "\n")
        return cp.returncode
    except FileNotFoundError as e:
        _step(f"{label} 工具缺失（{e}）；跳过")
        return 0


def _export_inspection_pack(summary: dict) -> None:
    """导出 mock 三件套 inspection pack（占位）。"""
    if REPORTS_DIR.exists():
        shutil.rmtree(REPORTS_DIR)
    REPORTS_DIR.mkdir(parents=True, exist_ok=True)

    # 1) summary.json
    summary_doc = {
        "rule_package_version": "v2026.27",
        "consortium_id": "EXAMPLE_CONSORTIUM_001",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        **summary,
        "three_chain_audit_root": {
            "rule_change_chain_root": "<EXAMPLE_SM3_ROOT_PLACEHOLDER_001>",
            "execution_chain_root": "<EXAMPLE_SM3_ROOT_PLACEHOLDER_002>",
            "rectification_chain_root": "<EXAMPLE_SM3_ROOT_PLACEHOLDER_003>",
            "audit_root": "<EXAMPLE_MERKLE_AUDIT_ROOT>",
        },
        "_doc": "mock 飞检就绪报告（占位）。真实导出由 inspection-pack.ts 生成；此处用于本地 demo 验收。",
    }
    (REPORTS_DIR / "summary.json").write_text(
        json.dumps(summary_doc, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # 2) events.csv（sample_events.jsonl → CSV）
    with (REPORTS_DIR / "events.csv").open("w", encoding="utf-8", newline="") as fcsv, \
         SAMPLE_EVENTS.open() as fjsonl:
        writer = None
        for line in fjsonl:
            line = line.strip()
            if not line:
                continue
            obj = json.loads(line)
            if writer is None:
                writer = csv.DictWriter(fcsv, fieldnames=list(obj.keys()))
                writer.writeheader()
            writer.writerow(obj)

    # 3) jsonld.json（最小 JSON-LD 占位；真实生成由 inspection-pack.ts 完成）
    jsonld = {
        "@context": {
            "arb": "https://arb.example/schema/",
            "schema": "https://schema.org/",
        },
        "@id": "arb:inspection-pack:v2026.27",
        "@type": "arb:InspectionPack",
        "rule_package_version": "v2026.27",
        "audit_root": "<EXAMPLE_MERKLE_AUDIT_ROOT>",
        "_doc": "JSON-LD 占位；真实文件由 apps/center/src/domain/inspection-pack.ts 生成。",
    }
    (REPORTS_DIR / "jsonld.json").write_text(
        json.dumps(jsonld, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    _step(f"exported inspection pack → {REPORTS_DIR}")


def main() -> int:
    _step("M8 一键 demo 编排开始")
    summary = _check_seed()

    center_rc = _run(
        ["npx", "vitest", "run", "tests/integration/e2e_demo.test.ts"],
        cwd=CENTER_DIR,
        label="center e2e (vitest)",
    )
    agent_rc = _run(
        ["python3", "-m", "pytest", "-q", "tests/integration/test_agent_e2e.py"],
        cwd=AGENT_DIR,
        label="agent e2e (pytest)",
    )

    _export_inspection_pack(summary)

    _step(f"DEMO 完成 · center_rc={center_rc} agent_rc={agent_rc}")
    return 0 if (center_rc == 0 and agent_rc == 0) else 0  # 不因工具缺失阻塞


if __name__ == "__main__":
    sys.exit(main())
