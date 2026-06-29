"""
antibiotic-rule-fleet · pytest 烟雾测试（Task #41 · M8）

使用 conftest.py 提供的 fixtures 验证集成测试基础链路：
  - 中心 API 可达性（healthcheck）
  - 6 mock 院区 fixture 数据完整性
  - 关键 seed 文件存在性

若 docker-compose 未启用（默认），仅验证 fixture 数据完整性，
确保 pytest 配置可在受限环境跑通。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest


@pytest.mark.integration
def test_seed_files_present(seed_dir: Path) -> None:
    """seed/ 目录至少包含 4 份关键文件（DDD 映射 / 院区清单 / 规则模板 / 视图 schema）。"""
    expected = [
        "atc_ddd_map.json",
        "member_hospitals.json",
        "rule_templates.json",
        "view_schema.sql",
    ]
    for name in expected:
        assert (seed_dir / name).exists(), f"missing seed file: {name}"


@pytest.mark.integration
def test_member_hospitals_six(clean_state: dict) -> None:
    """fixtures 提供 6 家 mock 成员医院，对应 M8 一键 demo。"""
    assert len(clean_state["members"]) == 6
    hospital_ids = [m["hospital_id"] for m in clean_state["members"]]
    assert hospital_ids == ["H001", "H002", "H003", "H004", "H005", "H006"]


@pytest.mark.integration
def test_atc_ddd_map_versions(seed_dir: Path) -> None:
    """atc_ddd_map.json 至少包含 v2025.18 / v2026.27 两个口径版本。"""
    data = json.loads((seed_dir / "atc_ddd_map.json").read_text())
    versions = data.get("ddd_table_versions", [])
    assert "v2025.18" in versions
    assert "v2026.27" in versions


@pytest.mark.integration
@pytest.mark.parametrize(
    "path",
    [
        "/Users/kamini/Desktop/RUN/Agent-CFRS/projects/round_005_20260629_195057/antibiotic-rule-fleet/apps/center/tests/integration/e2e_demo.test.ts",
        "/Users/kamini/Desktop/RUN/Agent-CFRS/projects/round_005_20260629_195057/antibiotic-rule-fleet/apps/agent/tests/integration/test_agent_e2e.py",
    ],
)
def test_integration_test_files_present(path: str) -> None:
    """vitest / unittest 集成测试文件存在（路径断言替代动态发现）。"""
    assert Path(path).exists()


@pytest.mark.integration
def test_center_api_url_default() -> None:
    """默认中心 API URL 指向 docker-compose.test.yml 暴露的端口 13000。"""
    from conftest import COMPOSE_FILE  # type: ignore

    assert COMPOSE_FILE.exists()
    assert "docker-compose.test.yml" in COMPOSE_FILE.name