"""M4 · 本地 CLI 子命令（status / rules / queue / replay / dlq / sign / export）单测。

覆盖：
  - status happy + JSON 形态（agent_id / rule_version / last_event_at）
  - rules happy（空 + 1 条已安装）
  - queue happy + type 过滤
  - replay happy + --wait-seconds 同步等待
  - dlq list happy
  - sign happy（--pkg-path）+ 失败路径（签名错误 / 文件不存在 / JSON 解析失败）
  - export happy（--pkg-json） + 失败路径（pkg 缺少 rule_package_id）
  - 端到端：rules → sign → status（验证 current 切换）
"""
from __future__ import annotations

import io
import json
import os
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import List

import pytest

# gmssl 在 Python 3.12+ 上偶有 ResourceWarning；这里静默
pytestmark = pytest.mark.filterwarnings("ignore::ResourceWarning")

REPO_ROOT = Path(__file__).resolve().parents[3]
AGENT_PKG = "antibiotic_rule_fleet_agent"

# 兼容：把 apps/agent 路径加入 sys.path（与既有测试一致）
sys.path.insert(0, str(REPO_ROOT / "apps" / "agent"))


def _cli_path() -> str:
    """返回 python -m antibiotic_rule_fleet_agent.cli 的子进程入口字符串。"""
    return sys.executable


def _run_cli(*args: str, env_overrides: dict | None = None) -> subprocess.CompletedProcess:
    """以子进程方式运行 CLI，cwd=REPO_ROOT 以保证包导入路径可用。

    将 apps/agent 加入 PYTHONPATH，以便 `python -m antibiotic_rule_fleet_agent.cli` 能
    找到包（与本地开发约定一致）。"""
    env = os.environ.copy()
    agent_path = str(REPO_ROOT / "apps" / "agent")
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        agent_path + (os.pathsep + existing if existing else "")
    )
    if env_overrides:
        env.update(env_overrides)
    return subprocess.run(
        [_cli_path(), "-m", f"{AGENT_PKG}.cli", *args],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(REPO_ROOT),
        timeout=60,
    )


def _gen_priv() -> str:
    """生成测试用 SM2 私钥（hex，64 字符）。"""
    return secrets.token_hex(32)


def _build_sealed_pkg(
    *,
    version: str = "v2026.27",
    pkg_id: str = "<EXAMPLE_PKG_ID_CLI>",
    ddd_table_version: str = "v2025.10",
    pharmacy_priv: str = "",
    medical_priv: str = "",
    entries: list | None = None,
    state: str = "sealed",
) -> dict:
    """构造最小可验签 SealedRulePackage（与 center signRulePackage 输出对齐）。

    与 test_cache_queue.py 内的 _build_sealed_pkg 等价；这里复制一份是为
    避免修改既有测试，同时让本测试文件 self-contained。
    """
    from antibiotic_rule_fleet_agent.cache import (
        ROLE_MEDICAL_DIRECTOR,
        ROLE_PHARMACY_DIRECTOR,
        canonicalize,
        sm3_hex,
    )
    from gmssl import sm2, func, sm3  # type: ignore

    if entries is None:
        entries = [
            {
                "atc5": "J01CA04",
                "generic_name": "amoxicillin",
                "tier": "non_restricted",
                "allowed_quals": ["attending", "chief", "resident"],
            },
            {
                "atc5": "J01DB01",
                "generic_name": "cefalexin",
                "tier": "restricted",
                "allowed_quals": ["attending", "chief"],
            },
        ]
    pkg = {
        "rule_package_id": pkg_id,
        "version": version,
        "ddd_table_version": ddd_table_version,
        "effective_at": "20260601T000000Z",
        "source_template_ref": "npc_2017_10",
        "prev_version_ref": None,
        "rollback_of": None,
        "entries": entries,
    }
    sign_input = canonicalize(pkg)
    package_hash = sm3_hex(sign_input)

    def _kg_xy(priv_hex: str) -> str:
        c = sm2.CryptSM2(public_key="", private_key=priv_hex)
        return c._kg(int(priv_hex, 16), sm2.default_ecc_table["g"])

    def _sign(data: str, priv_hex: str) -> str:
        # gmssl.mode=1 对齐 verify 侧（_verify_sm2 使用 mode=1 + 不带 04 前缀）
        pub_xy = _kg_xy(priv_hex)
        c = sm2.CryptSM2(public_key=pub_xy, private_key=priv_hex, mode=1)
        if len(data) % 2 == 1:
            data = "0" + data
        return c.sign_with_sm3(data.encode("utf-8"))

    pharmacy_pub = "04" + _kg_xy(pharmacy_priv)
    medical_pub = "04" + _kg_xy(medical_priv)
    pharmacy_sig = _sign(sign_input, pharmacy_priv)
    medical_sig = _sign(sign_input, medical_priv)

    def _fp(pub_hex: str) -> str:
        return sm3.sm3_hash(func.bytes_to_list(pub_hex.encode("utf-8")))

    pharmacy_cert = {
        "role": ROLE_PHARMACY_DIRECTOR,
        "signer_id": "pharmacy_<EXAMPLE_USER>",
        "display_name": "示例药学主任",
        "public_key": pharmacy_pub,
        "cert_fingerprint": _fp(pharmacy_pub),
        "algorithm": "SM2",
        "signature": pharmacy_sig,
    }
    medical_cert = {
        "role": ROLE_MEDICAL_DIRECTOR,
        "signer_id": "medical_<EXAMPLE_USER>",
        "display_name": "示例医务主任",
        "public_key": medical_pub,
        "cert_fingerprint": _fp(medical_pub),
        "algorithm": "SM2",
        "signature": medical_sig,
    }

    full = dict(pkg)
    full["package_hash_sm3"] = package_hash
    full["state"] = state
    full["signer_certs"] = [pharmacy_cert, medical_cert]
    return full


def _resolve_queue_db(hospital_id: str, base: Path) -> Path:
    """镜像 cli._resolve_queue_path 的默认路径。"""
    return base / "queue" / hospital_id / f"{hospital_id}.sqlite"


def _resolve_cache_db(hospital_id: str, base: Path) -> Path:
    """镜像 cli._resolve_cache_path 的默认路径。"""
    return base / "cache" / hospital_id / f"{hospital_id}.sqlite"


@pytest.fixture
def tmp_data_dir(tmp_path: Path) -> Path:
    """每个测试用独立数据目录（避免污染真实 ./data）。"""
    d = tmp_path / "data"
    d.mkdir(parents=True, exist_ok=True)
    return d


@pytest.fixture
def hospital_id() -> str:
    return "<EXAMPLE_HOSPITAL_ID_CLI>"


@pytest.fixture
def agent_id() -> str:
    return "<EXAMPLE_AGENT_ID_CLI>"


# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------


def test_status_json_with_agent_id(
    tmp_data_dir: Path, hospital_id: str, agent_id: str
) -> None:
    """status --json 应包含 hospital_id / agent_id / rule_version / last_event_at。"""
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--agent-id", agent_id,
        "--json",
        "status",
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir), "ARF_QUEUE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    payload = json.loads(cp.stdout)
    assert payload["hospital_id"] == hospital_id
    assert payload["agent_id"] == agent_id
    assert payload["rule_version"] is None  # 初始无规则
    assert payload["last_event_at"] is None
    assert "queue" in payload and "cache" in payload
    assert payload["queue"]["count"] == 0
    assert payload["cache"]["count"] == 0


def test_status_human_readable(
    tmp_data_dir: Path, hospital_id: str, agent_id: str
) -> None:
    """status 默认输出应包含 hospital_id / agent_id / rule_version / last_event_at。"""
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--agent-id", agent_id,
        "status",
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir), "ARF_QUEUE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    assert f"hospital_id={hospital_id}" in cp.stdout
    assert f"agent_id={agent_id}" in cp.stdout
    assert "rule_version=None" in cp.stdout
    assert "last_event_at=None" in cp.stdout


# ---------------------------------------------------------------------------
# rules + queue + replay
# ---------------------------------------------------------------------------


def test_rules_empty_then_with_install(
    tmp_data_dir: Path, hospital_id: str
) -> None:
    """rules 空 → 1 条已安装。"""
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--json", "rules",
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    assert json.loads(cp.stdout)["count"] == 0

    # 直接通过 cache 模块装入一条
    from antibiotic_rule_fleet_agent.cache import RulePackageCache

    pharmacy_priv = _gen_priv()
    medical_priv = _gen_priv()
    pkg = _build_sealed_pkg(pharmacy_priv=pharmacy_priv, medical_priv=medical_priv)
    cache = RulePackageCache(
        hospital_id=hospital_id,
        db_path=_resolve_cache_db(hospital_id, tmp_data_dir),
    )
    cache.verify_and_install(pkg, actor="test")
    cache.close()

    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--json", "rules",
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    rows = json.loads(cp.stdout)["rules"]
    assert len(rows) == 1
    assert rows[0]["version"] == "v2026.27"
    assert rows[0]["is_current"] is True
    assert "installed_at" in rows[0]


def test_queue_with_events(
    tmp_data_dir: Path, hospital_id: str
) -> None:
    """queue 写入 2 条不同类型事件后应能正确列出。"""
    from antibiotic_rule_fleet_agent.offline_queue import (
        OfflineQueue,
        TYPE_ALERT,
        TYPE_EXECUTION_EVENT,
    )

    q_path = _resolve_queue_db(hospital_id, tmp_data_dir)
    q = OfflineQueue(hospital_id=hospital_id, db_path=q_path)
    q.enqueue(TYPE_EXECUTION_EVENT, {"order_pseudo_id": "OP-001", "decision": "pass"})
    q.enqueue(TYPE_ALERT, {"order_pseudo_id": "OP-002", "decision": "block"})
    q.close()

    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--json", "queue", "--type", "all",
        env_overrides={"ARF_QUEUE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    payload = json.loads(cp.stdout)
    assert payload["total"] == 2
    assert payload["pending"] == 2
    by_type = payload["by_type"]
    assert by_type.get(TYPE_EXECUTION_EVENT) == 1
    assert by_type.get(TYPE_ALERT) == 1

    # type 过滤
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--json", "queue", "--type", TYPE_ALERT,
        env_overrides={"ARF_QUEUE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    payload = json.loads(cp.stdout)
    assert payload["total"] == 2  # total 不变
    assert len(payload["returned"]) == 1
    assert payload["returned"][0]["type"] == TYPE_ALERT


def test_replay_dry_run_with_wait(
    tmp_data_dir: Path, hospital_id: str
) -> None:
    """replay --wait-seconds 同步等待 ≥1s，flush 2 条事件 dry-run 应成功。"""
    from antibiotic_rule_fleet_agent.offline_queue import (
        OfflineQueue,
        TYPE_EXECUTION_EVENT,
    )

    q_path = _resolve_queue_db(hospital_id, tmp_data_dir)
    q = OfflineQueue(hospital_id=hospital_id, db_path=q_path)
    q.enqueue(TYPE_EXECUTION_EVENT, {"order_pseudo_id": "OP-100", "decision": "pass"})
    q.enqueue(TYPE_EXECUTION_EVENT, {"order_pseudo_id": "OP-101", "decision": "block"})
    q.close()

    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--json", "replay", "--wait-seconds", "1", "--max-batch", "10",
        env_overrides={"ARF_QUEUE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    payload = json.loads(cp.stdout)
    assert payload["wait_seconds"] == 1
    assert payload["result"]["attempted"] == 2
    assert payload["result"]["succeeded"] == 2
    assert payload["result"]["failed"] == 0


# ---------------------------------------------------------------------------
# dlq list
# ---------------------------------------------------------------------------


def test_dlq_list_empty(
    tmp_data_dir: Path, hospital_id: str
) -> None:
    """dlq list 空场景。"""
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--adapter-type", "mock_his",
        "--json", "dlq", "list",
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    payload = json.loads(cp.stdout)
    assert payload["count_total"] == 0
    assert payload["entries"] == []


# ---------------------------------------------------------------------------
# sign（手动验签安装）
# ---------------------------------------------------------------------------


def test_sign_happy(tmp_data_dir: Path, hospital_id: str) -> None:
    """sign --pkg-path 装入合规 pkg 应成功，status 显示 current rule_version。

    注：pkg_id 长度选择需保证 `canonicalize(pkg)` 输出长度为**偶数**——SM2
    sign_with_sm3 与 verify_with_sm3 对奇数长度 hex data 处理不一致（gmssl
    bug；见 cache._verify_sm2 注释）。这里用 20 字符的占位 ID 凑偶数。
    """
    pharmacy_priv = _gen_priv()
    medical_priv = _gen_priv()
    pkg = _build_sealed_pkg(
        version="v2026.99",
        pkg_id="<EXAMPLE_PKG_ID_SIG>",  # 20 chars → canonicalize 偶数长度
        pharmacy_priv=pharmacy_priv,
        medical_priv=medical_priv,
    )
    pkg_file = tmp_data_dir / "pkg.json"
    pkg_file.write_text(json.dumps(pkg, ensure_ascii=False), encoding="utf-8")

    cp = _run_cli(
        "--hospital-id", hospital_id,
        "sign",
        "--pkg-path", str(pkg_file),
        "--actor", "cli:test",
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    payload = json.loads(cp.stdout)
    assert payload["ok"] is True
    assert payload["package_id"] == "<EXAMPLE_PKG_ID_SIG>"
    assert payload["version"] == "v2026.99"
    assert payload["is_current"] is True

    # status 验证 current
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "--json", "status",
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 0, cp.stderr
    s = json.loads(cp.stdout)
    assert s["rule_version"] == "v2026.99"
    assert s["cache"]["current"]["package_id"] == "<EXAMPLE_PKG_ID_SIG>"


def test_sign_file_not_found(
    tmp_data_dir: Path, hospital_id: str
) -> None:
    """sign 路径不存在应返回 code=FILE_NOT_FOUND 且 exit=2。"""
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "sign",
        "--pkg-path", str(tmp_data_dir / "missing.json"),
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 2
    payload = json.loads(cp.stdout)
    assert payload["ok"] is False
    assert payload["code"] == "FILE_NOT_FOUND"


def test_sign_invalid_json(
    tmp_data_dir: Path, hospital_id: str
) -> None:
    """sign 解析失败应返回 code=JSON_PARSE_ERROR 且 exit=2。"""
    bad = tmp_data_dir / "bad.json"
    bad.write_text("{ this is not valid json", encoding="utf-8")
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "sign", "--pkg-path", str(bad),
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 2
    payload = json.loads(cp.stdout)
    assert payload["ok"] is False
    assert payload["code"] == "JSON_PARSE_ERROR"


def test_sign_bad_signature(
    tmp_data_dir: Path, hospital_id: str
) -> None:
    """sign 签名错误应返回 code 来自 SignatureVerificationError。"""
    from antibiotic_rule_fleet_agent.cache import (
        ROLE_MEDICAL_DIRECTOR,
        ROLE_PHARMACY_DIRECTOR,
        canonicalize,
        sm3_hex,
    )

    priv1 = _gen_priv()
    priv2 = _gen_priv()
    pkg = _build_sealed_pkg(pharmacy_priv=priv1, medical_priv=priv1)
    # 用 priv2 改 pharmacy 签名
    pkg["signer_certs"][0]["signature"] = "00" * 64
    pkg["signer_certs"][0]["public_key"] = "04" + "00" * 64

    pkg_file = tmp_data_dir / "bad_sig.json"
    pkg_file.write_text(json.dumps(pkg, ensure_ascii=False), encoding="utf-8")

    cp = _run_cli(
        "--hospital-id", hospital_id,
        "sign", "--pkg-path", str(pkg_file),
        env_overrides={"ARF_CACHE_DIR": str(tmp_data_dir)},
    )
    assert cp.returncode == 1
    payload = json.loads(cp.stdout)
    assert payload["ok"] is False
    # 期望 code 来自签名校验失败分支（非 FILE_NOT_FOUND / JSON_PARSE_ERROR）
    assert payload["code"] not in {"FILE_NOT_FOUND", "JSON_PARSE_ERROR", "CACHE_ERROR"}


# ---------------------------------------------------------------------------
# export（离线 U 盘导出）
# ---------------------------------------------------------------------------


def test_export_happy(tmp_data_dir: Path, hospital_id: str) -> None:
    """export 应生成 tar.gz 且大小 > 0。"""
    priv = _gen_priv()
    pkg = _build_sealed_pkg(
        version="v2026.50",
        pkg_id="<EXAMPLE_PKG_ID_EXPORT>",
        pharmacy_priv=priv,
        medical_priv=priv,
    )
    pkg_file = tmp_data_dir / "pkg_export.json"
    pkg_file.write_text(json.dumps(pkg, ensure_ascii=False), encoding="utf-8")
    out_dir = tmp_data_dir / "out"
    out_dir.mkdir()

    cp = _run_cli(
        "--hospital-id", hospital_id,
        "export",
        "--pkg-json", str(pkg_file),
        "--out-dir", str(out_dir),
        env_overrides={},
    )
    assert cp.returncode == 0, cp.stderr
    payload = json.loads(cp.stdout)
    assert payload["ok"] is True
    assert payload["hospital_id"] == hospital_id
    tarball = Path(payload["out"])
    assert tarball.exists()
    assert tarball.stat().st_size > 0
    assert tarball.suffix == ".gz"


def test_export_invalid_pkg(tmp_data_dir: Path, hospital_id: str) -> None:
    """export pkg 缺少 rule_package_id 应返回 code=INVALID_PKG 且 exit=1。"""
    bad = tmp_data_dir / "bad_pkg.json"
    bad.write_text(json.dumps({"version": "v0.0.0"}), encoding="utf-8")
    out_dir = tmp_data_dir / "out"
    out_dir.mkdir()
    cp = _run_cli(
        "--hospital-id", hospital_id,
        "export",
        "--pkg-json", str(bad),
        "--out-dir", str(out_dir),
        env_overrides={},
    )
    assert cp.returncode == 1
    payload = json.loads(cp.stdout)
    assert payload["ok"] is False
    assert payload["code"] == "INVALID_PKG"
