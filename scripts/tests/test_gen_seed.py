#!/usr/bin/env python3
"""
antibiotic-rule-fleet · M8 · gen_seed.py 单测

覆盖范围：
  - sample_events.jsonl  ≥500 条
  - 三类事件分布 70% pass + 25% block + 5% escalate（允许 ±5% 浮动）
  - 反拟真纪律：所有 order_id / patient_id 均为 <EXAMPLE_*_NNN> 占位
  - 4 份 seed 文件均能正常生成（CLI happy path）
  - member_hospitals.json 6 家医院 / adapter_type 至少 3 种 / 含 channel_priority
  - atc_ddd_map.json ≥20 条 ATC5 / 含 ddd_table_versions 字段
  - rule_templates.json 三级目录齐全
  - view_schema.sql 含 v_antibiotic_orders 视图定义

运行：cd antibiotic-rule-fleet && pytest scripts/tests/gen_seed.test.py -v
"""

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).resolve().parents[2]  # antibiotic-rule-fleet/
GEN_SCRIPT = REPO_ROOT / "scripts" / "gen_seed.py"


# --------------------------------------------------------------------------- #
# Fixtures                                                                   #
# --------------------------------------------------------------------------- #


@pytest.fixture(scope="module")
def tmp_seed_dir(tmp_path_factory) -> Path:
    """生成全部 5 份 seed 到临时目录（module scope，减少重复生成）。"""
    out_dir = tmp_path_factory.mktemp("seed_out")
    result = subprocess.run(
        [sys.executable, str(GEN_SCRIPT), "--all", "--out-dir", str(out_dir)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, f"gen_seed.py failed:\nSTDOUT:{result.stdout}\nSTDERR:{result.stderr}"
    return out_dir


def _load_events(path: Path) -> list[dict]:
    with path.open("r", encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


# --------------------------------------------------------------------------- #
# Tests                                                                      #
# --------------------------------------------------------------------------- #


def test_sample_events_count_ge_500(tmp_seed_dir: Path) -> None:
    """sample_events.jsonl ≥ 500 条。"""
    events = _load_events(tmp_seed_dir / "sample_events.jsonl")
    assert len(events) >= 500, f"expected >= 500 events, got {len(events)}"


def test_sample_events_distribution(tmp_seed_dir: Path) -> None:
    """三类事件分布：70% pass + 25% block + 5% escalate（允许 ±5% 浮动）。"""
    events = _load_events(tmp_seed_dir / "sample_events.jsonl")
    total = len(events)
    n_pass = sum(1 for e in events if e["decision"] == "pass")
    n_block = sum(1 for e in events if e["decision"] == "block")
    n_escalate = sum(1 for e in events if e["decision"] == "escalate")

    # 允许 ±5% 浮动（覆盖不同随机种子 / 池子大小）
    assert 0.65 <= n_pass / total <= 0.75, f"pass ratio {n_pass / total:.3f} out of range [0.65, 0.75]"
    assert 0.20 <= n_block / total <= 0.30, f"block ratio {n_block / total:.3f} out of range [0.20, 0.30]"
    assert 0.00 <= n_escalate / total <= 0.10, f"escalate ratio {n_escalate / total:.3f} out of range [0, 0.10]"


def test_sample_events_no_real_ids(tmp_seed_dir: Path) -> None:
    """反拟真：所有 order_id / patient_pseudo_id 均为 <EXAMPLE_*_NNN> 占位。"""
    events = _load_events(tmp_seed_dir / "sample_events.jsonl")
    placeholder_re = re.compile(r"^<EXAMPLE_(ORDER|PATIENT)_ID_\d{4}>$")

    bad = []
    for e in events:
        if not placeholder_re.match(e.get("order_id", "")):
            bad.append(("order_id", e.get("order_id")))
        if not placeholder_re.match(e.get("patient_pseudo_id", "")):
            bad.append(("patient_pseudo_id", e.get("patient_pseudo_id")))
    assert not bad, f"found non-placeholder IDs: {bad[:5]}"

    # 禁止出现疑似真实住院号 / 身份证号格式（18 位数字 / 6+ 位连续数字串）
    real_id_pattern = re.compile(r"\b\d{15,18}\b")
    for e in events[:50]:  # 抽样 50 条
        blob = json.dumps(e, ensure_ascii=False)
        assert not real_id_pattern.search(blob), f"suspicious real ID in {blob[:200]}"


def test_member_hospitals_shape(tmp_seed_dir: Path) -> None:
    """member_hospitals.json: 6 家成员医院 / ≥3 种 adapter_type / 含 channel_priority。"""
    data = json.loads((tmp_seed_dir / "member_hospitals.json").read_text(encoding="utf-8"))
    members = data["members"]
    assert len(members) == 6, f"expected 6 members, got {len(members)}"

    adapter_types = {m["adapter_type"] for m in members}
    assert len(adapter_types) >= 3, f"expected >=3 adapter_types, got {adapter_types}"

    for m in members:
        assert "hospital_id" in m
        assert "name" in m
        assert isinstance(m.get("channel_priority"), list) and len(m["channel_priority"]) > 0
        # 至少包含主通道之一
        assert any(ch in {"mqtt", "https", "satellite_mock", "offline_usb"} for ch in m["channel_priority"])

    # 牵头医院
    lead = [m for m in members if m.get("tier_role") == "lead"]
    assert len(lead) == 1, "expected exactly 1 lead hospital"


def test_atc_ddd_map_shape(tmp_seed_dir: Path) -> None:
    """atc_ddd_map.json: ≥20 条 ATC5 / 含 ddd_table_versions 字段。"""
    data = json.loads((tmp_seed_dir / "atc_ddd_map.json").read_text(encoding="utf-8"))
    assert "ddd_table_versions" in data
    assert len(data["ddd_table_versions"]) >= 2, "expected >=2 ddd_table_versions"

    for ver, body in data["maps"].items():
        assert ver in data["ddd_table_versions"]
        assert len(body["records"]) >= 20, f"version {ver}: expected >=20 ATC5 records, got {len(body['records'])}"
        for rec in body["records"]:
            assert re.match(r"^[A-Z]\d{2}[A-Z]{2}\d{2}$", rec["atc5"]), f"bad ATC5: {rec['atc5']}"
            assert rec["tier"] in {"non_restricted", "restricted", "special"}
            assert "ddd_value" in rec and rec["ddd_value"] > 0


def test_rule_templates_shape(tmp_seed_dir: Path) -> None:
    """rule_templates.json: 三级目录齐全。"""
    data = json.loads((tmp_seed_dir / "rule_templates.json").read_text(encoding="utf-8"))
    tiers = {t["tier"] for t in data["tiers"]}
    assert tiers == {"non_restricted", "restricted", "special"}, f"missing tiers: {tiers}"

    # 三级目录均有 min_qual_required
    for t in data["tiers"]:
        assert t["min_qual_required"] in {"resident", "attending", "infection_md"}


def test_view_schema_contains_view(tmp_seed_dir: Path) -> None:
    """view_schema.sql: 含 v_antibiotic_orders 视图定义。"""
    sql = (tmp_seed_dir / "view_schema.sql").read_text(encoding="utf-8")
    assert "CREATE OR REPLACE VIEW v_antibiotic_orders" in sql
    assert "order_id" in sql
    assert "atc_code" in sql
    assert "prescriber_qual" in sql
    assert "order_ts" in sql


def test_cli_subcommand_sample_events(tmp_path) -> None:
    """CLI 子命令：sample_events 可独立运行。"""
    out_dir = tmp_path / "seed_cli"
    result = subprocess.run(
        [sys.executable, str(GEN_SCRIPT), "sample_events", "--count", "550", "--out-dir", str(out_dir)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, f"CLI failed:\nSTDOUT:{result.stdout}\nSTDERR:{result.stderr}"
    assert (out_dir / "sample_events.jsonl").exists()
    events = _load_events(out_dir / "sample_events.jsonl")
    assert len(events) == 550


def test_cli_rejects_count_below_500(tmp_path) -> None:
    """CLI: --count < 500 必须拒绝。"""
    out_dir = tmp_path / "seed_cli_neg"
    result = subprocess.run(
        [sys.executable, str(GEN_SCRIPT), "sample_events", "--count", "100", "--out-dir", str(out_dir)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=30,
    )
    # gen_sample_events 内部 ValueError → 非 0 退出码
    assert result.returncode != 0, "should reject count < 500"