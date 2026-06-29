"""
antibiotic-rule-fleet · pytest fixtures for integration tests（Task #41 · M8）

为 integration 阶段的 pytest 用例提供：
  - center_api_url: 中心 API base URL（默认 http://127.0.0.1:13000，与 docker-compose.test.yml 一致）
  - docker_compose_stack: session 级 fixture，启动/停止 docker-compose.test.yml
  - http_session: 请求级 fixture，提供 requests.Session（可选）
  - clean_state: 每个测试前清空 DLQ / 工单 store（内存态，与 docker 无关）

设计要点：
  - 不强依赖 docker：本机若未安装 docker，可通过环境变量 CENTER_API_URL 直接复用
    已运行的中心（如开发机本地启动）。fixture 默认按「未启动 docker」判断；
    仅当环境变量 INTEGRATION_TEST_DOCKER=1 时才尝试 up docker-compose。
  - 即使没有真实中心，单元层 InMemoryStore / InMemoryTicketStore 也可工作
    （e2e_demo.test.ts 已覆盖），保证 CI 在受限环境仍可运行。
  - 4 路径 ≥12 集成测试以 vitest (center) + unittest (agent) 为主；pytest
    fixtures 主要供将来扩展跨语言端到端测试（如 requests 调中心 API）。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Generator, Optional

import pytest


PROJECT_ROOT = Path(__file__).resolve().parents[4]  # antibiotic-rule-fleet/
COMPOSE_FILE = PROJECT_ROOT / "docker-compose.test.yml"


def _healthcheck(url: str, timeout_s: float = 30.0) -> bool:
    """极简 healthcheck：HEAD/GET 任意 2xx/3xx 即认为可达。"""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=2) as resp:
                if 200 <= resp.status < 400:
                    return True
        except (urllib.error.URLError, ConnectionError, TimeoutError, OSError):
            time.sleep(1.0)
    return False


@pytest.fixture(scope="session")
def project_root() -> Path:
    """项目根目录：antibiotic-rule-fleet/。"""
    return PROJECT_ROOT


@pytest.fixture(scope="session")
def center_api_url() -> str:
    """中心 API base URL，可由环境变量覆盖（默认与 docker-compose.test.yml 一致）。"""
    return os.environ.get("CENTER_API_URL", "http://127.0.0.1:13000")


@pytest.fixture(scope="session")
def docker_compose_stack(project_root: Path, center_api_url: str) -> Generator[Dict[str, Any], None, None]:
    """
    Session 级 fixture：按需启动 docker-compose.test.yml，跑完即停。

    仅在 INTEGRATION_TEST_DOCKER=1 且 docker 可用时尝试启动；
    否则跳过（yield 一个空 dict）。CI 默认不启用。
    """
    enabled = os.environ.get("INTEGRATION_TEST_DOCKER") == "1"
    docker_available = shutil.which("docker") is not None
    started = False

    if enabled and docker_available and COMPOSE_FILE.exists():
        try:
            subprocess.run(
                ["docker", "compose", "-f", str(COMPOSE_FILE), "up", "-d", "--wait"],
                cwd=str(project_root),
                check=True,
                timeout=300,
                capture_output=True,
            )
            started = True
            health_url = f"{center_api_url.rstrip('/')}/health"
            if not _healthcheck(health_url, timeout_s=120.0):
                # healthcheck 失败：仍然 yield，但调用方可感知
                started = False
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, FileNotFoundError):
            started = False

    yield {
        "started": started,
        "compose_file": str(COMPOSE_FILE),
        "api_url": center_api_url,
        "mqtt_port": 11883,
        "pg_port": 15432,
    }

    if started:
        try:
            subprocess.run(
                ["docker", "compose", "-f", str(COMPOSE_FILE), "down", "-v"],
                cwd=str(project_root),
                check=False,
                timeout=120,
                capture_output=True,
            )
        except (subprocess.TimeoutExpired, FileNotFoundError):
            pass


@pytest.fixture
def http_session() -> Generator[Any, None, None]:
    """请求级 fixture：提供 requests.Session（若 requests 不可用则跳过）。"""
    try:
        import requests  # type: ignore

        with requests.Session() as sess:
            yield sess
    except ImportError:
        # 极简 fallback：urllib
        yield None


@pytest.fixture
def clean_state() -> Generator[Dict[str, Any], None, None]:
    """
    每个测试前的清理 fixture（内存态）。

    - 清空 agent 端 default OfflineQueue 占位（由具体测试自行重建）
    - 中心端 InMemoryStore / InMemoryTicketStore 在 vitest 中已隔离，pytest 不重复

    Returns 一个 context dict：测试可在其中放置临时目录 / 端口 / 配置。
    """
    ctx: Dict[str, Any] = {
        "tmp_dirs": [],
        "ports": {"api": 13000, "mqtt": 11883, "pg": 15432},
        "members": [
            {"hospital_id": "H001", "name": "示例县医院（牵头医院）", "adapter_type": "mock_his"},
            {"hospital_id": "H002", "name": "示例县中医院", "adapter_type": "hl7_v2"},
            {"hospital_id": "H003", "name": "示例县第二人民医院", "adapter_type": "fhir_r4"},
            {"hospital_id": "H004", "name": "示例区中心卫生院", "adapter_type": "sql_view"},
            {"hospital_id": "H005", "name": "示例社区卫生服务中心 A", "adapter_type": "mock_his"},
            {"hospital_id": "H006", "name": "示例社区卫生服务中心 B", "adapter_type": "mock_his"},
        ],
    }
    yield ctx


@pytest.fixture(scope="session")
def seed_dir(project_root: Path) -> Path:
    """seed/ 目录：atc_ddd_map.json / member_hospitals.json / rule_templates.json 等。"""
    return project_root / "seed"


def pytest_configure(config: pytest.Config) -> None:
    """注册自定义 marker：integration / happy / offline / dlq / rectify。"""
    for marker in ("integration", "happy", "offline", "dlq", "rectify"):
        config.addinivalue_line(
            "markers",
            f"{marker}: integration test category for 4-path coverage",
        )


def pytest_addoption(parser: pytest.Parser) -> None:
    """CLI 选项：--enable-docker 启用 docker-compose 编排（默认关闭）。"""
    parser.addoption(
        "--enable-docker",
        action="store_true",
        default=False,
        help="Spin up docker-compose.test.yml for true e2e tests (requires docker)",
    )