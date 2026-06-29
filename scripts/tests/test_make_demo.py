#!/usr/bin/env python3
"""
antibiotic-rule-fleet · M8 · make_demo.py 单测

覆盖范围：
  - make_demo.py 端到端跑通（≥3 个验收点）
  - seed 4 份数据集齐全（events ≥500 / members=6 / templates / ddd）
  - reports/inspection-sample/v2026.27/ 三件套产出（jsonld + events.csv + summary）
  - 反拟真纪律：所有 hospital_id / order_id / patient_id 均为 <EXAMPLE_*> 占位
  - 端到端耗时 < 30 秒（CI 本地）

运行：cd antibiotic-rule-fleet && pytest scripts/tests/make_demo.test.py -v
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).resolve().parents[2]  # antibiotic-rule-fleet/
MAKE_DEMO = REPO_ROOT / "scripts" / "make_demo.py"
SEED_DIR = REPO_ROOT / "seed"
REPORTS_DIR = REPO_ROOT / "reports" / "inspection-sample" / "v2026.27"


# --------------------------------------------------------------------------- #
# Fixtures                                                                   #
# --------------------------------------------------------------------------- #


@pytest.fixture(scope="module")
def make_demo_run() -> dict:
    """执行 make_demo.py 并返回结果（run_once；后续 test 共享同一份输出）。"""
    if not MAKE_DEMO.exists():
        pytest.fail(f"missing make_demo.py: {MAKE_DEMO}")

    # 前置：seed 必须先存在（由 gen_seed.py 或 seed_demo.sh 生成）
    required_seeds = [
        SEED_DIR / "sample_events.jsonl",
        SEED_DIR / "member_hospitals.json",
        SEED_DIR / "rule_templates.json",
        SEED_DIR / "atc_ddd_map.json",
    ]
    missing = [p for p in required_seeds if not p.exists()]
    if missing:
        pytest.fail(f"missing seed files: {missing}; run scripts/gen_seed.py first")

    start = time.monotonic()
    result = subprocess.run(
        [sys.executable, str(MAKE_DEMO)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=120,
    )
    elapsed = time.monotonic() - start

    return {
        "returncode": result.returncode,
        "stdout": result.stdout,
        "stderr": result.stderr,
        "elapsed": elapsed,
    }


# --------------------------------------------------------------------------- #
# Tests                                                                      #
# --------------------------------------------------------------------------- #


def test_make_demo_runs_end_to_end(make_demo_run: dict) -> None:
    """make_demo.py 必须端到端跑通（returncode == 0；不阻塞于工具缺失）。"""
    assert make_demo_run["returncode"] == 0, (
        f"make_demo.py exit {make_demo_run['returncode']}\n"
        f"STDOUT:\n{make_demo_run['stdout'][-2000:]}\n"
        f"STDERR:\n{make_demo_run['stderr'][-2000:]}"
    )


def test_make_demo_under_30_seconds(make_demo_run: dict) -> None:
    """端到端耗时 < 30 秒（MVP 验收：30 秒内可启动 + 注入 + 触发 + 导出）。"""
    assert make_demo_run["elapsed"] < 30.0, (
        f"elapsed {make_demo_run['elapsed']:.2f}s exceeds 30s budget"
    )


def test_inspection_pack_three_files(make_demo_run: dict) -> None:
    """reports/inspection-sample/v2026.27/ 三件套产出（jsonld + events.csv + summary）。"""
    assert REPORTS_DIR.exists(), f"inspection pack dir missing: {REPORTS_DIR}"

    required = ["jsonld.json", "events.csv", "summary.json"]
    missing = [f for f in required if not (REPORTS_DIR / f).exists()]
    assert not missing, f"missing inspection pack files: {missing}"


def test_inspection_summary_jsonld_shape(make_demo_run: dict) -> None:
    """summary.json + jsonld.json 字段完整 + 反拟真占位。"""
    summary = json.loads((REPORTS_DIR / "summary.json").read_text(encoding="utf-8"))
    jsonld = json.loads((REPORTS_DIR / "jsonld.json").read_text(encoding="utf-8"))

    # summary 必须字段
    for key in ("rule_package_version", "consortium_id", "events_count",
                "members_count", "members", "three_chain_audit_root"):
        assert key in summary, f"summary.json missing key: {key}"

    assert summary["rule_package_version"] == "v2026.27"
    assert summary["members_count"] == 6
    assert summary["events_count"] >= 500

    # jsonld 必须字段
    assert "@context" in jsonld
    assert "@id" in jsonld
    assert "@type" in jsonld
    assert jsonld["rule_package_version"] == "v2026.27"

    # 反拟真：summary + jsonld 不含真实 ID
    blob = json.dumps(summary, ensure_ascii=False) + json.dumps(jsonld, ensure_ascii=False)
    real_id_pattern = re.compile(r"\b\d{15,18}\b")
    assert not real_id_pattern.search(blob), "suspicious real ID in summary/jsonld"

    # 三链根哈希必须是 <EXAMPLE_*> 占位
    for chain_root in summary["three_chain_audit_root"].values():
        assert chain_root.startswith("<EXAMPLE_"), f"audit root not placeholder: {chain_root}"


def test_events_csv_matches_sample(make_demo_run: dict) -> None:
    """events.csv 行数 = sample_events.jsonl 行数（导出保真）。"""
    sample_lines = sum(1 for _ in (SEED_DIR / "sample_events.jsonl").open())
    csv_lines = sum(1 for _ in (REPORTS_DIR / "events.csv").open()) - 1  # 减去 header

    assert csv_lines == sample_lines, (
        f"events.csv ({csv_lines}) != sample_events.jsonl ({sample_lines})"
    )
    assert csv_lines >= 500, f"events.csv too few rows: {csv_lines}"


def test_seed_three_tiers_and_six_members(make_demo_run: dict) -> None:
    """seed/member_hospitals.json: 6 家成员医院 / ≥3 种 adapter_type / 含 channel_priority。"""
    members_doc = json.loads((SEED_DIR / "member_hospitals.json").read_text(encoding="utf-8"))
    members = members_doc["members"]
    assert len(members) == 6, f"expected 6 members, got {len(members)}"

    adapter_types = {m["adapter_type"] for m in members}
    assert len(adapter_types) >= 3, f"expected ≥3 adapter_types, got {adapter_types}"

    for m in members:
        assert m.get("channel_priority"), f"member {m.get('hospital_id')} missing channel_priority"


def test_seed_templates_three_tiers(make_demo_run: dict) -> None:
    """seed/rule_templates.json 三级目录齐全（non_restricted / restricted / special）。"""
    templates = json.loads((SEED_DIR / "rule_templates.json").read_text(encoding="utf-8"))
    tiers = {t["tier"] for t in templates["tiers"]}
    assert tiers == {"non_restricted", "restricted", "special"}, f"missing tiers: {tiers}"


def test_atc_ddd_map_multi_version(make_demo_run: dict) -> None:
    """seed/atc_ddd_map.json 至少含 2 套 DDD 表版本（用于多口径对比）。"""
    ddd = json.loads((SEED_DIR / "atc_ddd_map.json").read_text(encoding="utf-8"))
    assert "ddd_table_versions" in ddd
    assert len(ddd["ddd_table_versions"]) >= 2, (
        f"expected ≥2 ddd_table_versions, got {len(ddd['ddd_table_versions'])}"
    )
    for ver, body in ddd["maps"].items():
        assert len(body["records"]) >= 20, f"version {ver}: <20 ATC5 records"