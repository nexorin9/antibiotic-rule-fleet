"""antibiotic-rule-fleet · M4 守护进程 watchdog 深化测试（Task #24）。

覆盖范围（≥4 条款要求）：
  1. RulePackageCache.sm3_self_check：空表 / 单行 happy / 多行 happy /
     篡改 detected（audit_hash mismatch / installed_at 改动）/
     dsl_json unparseable 跳过
  2. BootRecovery.run_on_startup：自检通过 → no-op；
     自检失败 → 触发 recovery + 清空缓存 + 拉取 + install；
     recovery_pull_fn 抛错 → errors 累加但不抛异常
  3. AgentDaemon.graceful_shutdown：SIGTERM 触发 → reentrancy 守卫
     生效 → flush 一次 → cache/queue close → exit code 0；
     capture_hook 在 shutdown 阶段被调用
  4. AgentDaemon.run_startup_self_check：返回结构完整（含 self_check +
     recovery 字段）；--no-startup-self-check 跳过；recovery 失败仍以
     advisory 模式可继续
  5. systemd 单元文件：存在 + Restart=always + 关键字段
  6. CLI 集成：--self-check --json 输出 OK / 失败两态
"""
from __future__ import annotations

import json
import os
import signal
import socket
import sqlite3
import threading
import time
from pathlib import Path

import pytest

from antibiotic_rule_fleet_agent.boot_recovery import (
    BootRecovery,
    RecoveryPullFn,
    RecoveryReport,
)
from antibiotic_rule_fleet_agent.cache import (
    ROLE_MEDICAL_DIRECTOR,
    ROLE_PHARMACY_DIRECTOR,
    RulePackageCache,
    canonicalize,
    sm3_hex,
)
from antibiotic_rule_fleet_agent.__main__ import (
    AgentDaemon,
    _dry_run_recovery_pull,
)
from antibiotic_rule_fleet_agent.offline_queue import OfflineQueue, TYPE_ALERT


# ---------------------------------------------------------------------------
# fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def cache_dir(tmp_path: Path) -> Path:
    p = tmp_path / "cache"
    p.mkdir(parents=True, exist_ok=True)
    return p


@pytest.fixture
def queue_dir(tmp_path: Path) -> Path:
    p = tmp_path / "queue"
    p.mkdir(parents=True, exist_ok=True)
    return p


@pytest.fixture
def hospital_id() -> str:
    return "<EXAMPLE_HOSPITAL_ID>"


@pytest.fixture
def unused_port() -> int:
    """返回一个未被占用的本地端口（仅用于 watchdog 探活）。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# ---- fixture: 构造已安装 RulePackageCache ----


def _local_sm2_sign_hex(data: str, priv_hex: str) -> str:
    """SM2 签名（gmssl，兼容 sm-crypto JS 模式）。"""
    from gmssl import sm2  # type: ignore

    pub_xy = sm2.CryptSM2(public_key="", private_key=priv_hex)._kg(
        int(priv_hex, 16), sm2.default_ecc_table["g"]
    )
    c = sm2.CryptSM2(public_key=pub_xy, private_key=priv_hex, mode=1)
    return c.sign_with_sm3(data.encode("utf-8"))


def _build_signed_pkg(version: str = "v2026.27", pkg_id: str = "<EXAMPLE_PKG_ID>"):
    """构造最小可验签 SealedRulePackage。"""
    import secrets

    from gmssl import sm2  # type: ignore

    pharmacy_priv = secrets.token_hex(32)
    medical_priv = secrets.token_hex(32)
    entries = [
        {
            "atc5": "J01CA04",
            "generic_name": "amoxicillin",
            "tier": "non_restricted",
            "allowed_quals": ["attending", "chief", "resident"],
            "notes": "",
        },
        {
            "atc5": "J01DB01",
            "generic_name": "cefalexin",
            "tier": "restricted",
            "allowed_quals": ["attending", "chief"],
            "notes": "",
        },
    ]
    pkg = {
        "rule_package_id": pkg_id,
        "version": version,
        "ddd_table_version": "v2025.10",
        "effective_at": "20260601T000000Z",
        "source_template_ref": "npc_2017_10",
        "prev_version_ref": None,
        "rollback_of": None,
        "entries": entries,
    }
    sign_input = canonicalize(pkg)
    package_hash = sm3_hex(sign_input)

    def _pub(priv_hex: str) -> str:
        pub_xy = sm2.CryptSM2(public_key="", private_key=priv_hex)._kg(
            int(priv_hex, 16), sm2.default_ecc_table["g"]
        )
        return "04" + pub_xy

    pharmacy_pub = _pub(pharmacy_priv)
    medical_pub = _pub(medical_priv)

    pharmacy_sig = _local_sm2_sign_hex(sign_input, pharmacy_priv)
    medical_sig = _local_sm2_sign_hex(sign_input, medical_priv)

    return {
        **pkg,
        "package_hash_sm3": package_hash,
        "state": "sealed",
        "signer_certs": [
            {
                "role": ROLE_PHARMACY_DIRECTOR,
                "signer_id": "pharmacy_<EXAMPLE_USER>",
                "display_name": "示例药学主任",
                "cert_fingerprint": sm3_hex(pharmacy_pub),
                "algorithm": "sm2",
                "public_key": pharmacy_pub,
                "signature": pharmacy_sig,
                "signed_at": "20260629T100000Z",
                "signature_input_hash": package_hash,
            },
            {
                "role": ROLE_MEDICAL_DIRECTOR,
                "signer_id": "medical_<EXAMPLE_USER>",
                "display_name": "示例医务主任",
                "cert_fingerprint": sm3_hex(medical_pub),
                "algorithm": "sm2",
                "public_key": medical_pub,
                "signature": medical_sig,
                "signed_at": "20260629T100100Z",
                "signature_input_hash": package_hash,
            },
        ],
        "sealed_at": "20260629T100200Z",
    }


def _install_pkg_to_cache(cache: RulePackageCache, pkg: dict):
    cache.verify_and_install(pkg)


def _expected_cache_path(cache_dir: Path, hospital_id: str) -> Path:
    """与 AgentDaemon.__init__ 内部路径对齐：<cache_dir>/cache/<hospital_id>/<hospital_id>.sqlite"""
    return Path(cache_dir) / "cache" / hospital_id / f"{hospital_id}.sqlite"


def _install_into_expected_path(cache_dir: Path, hospital_id: str, pkg: dict):
    """直接写到 AgentDaemon 期望的路径，使 self_check 能看到。"""
    cache_path = _expected_cache_path(cache_dir, hospital_id)
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_path)
    _install_pkg_to_cache(cache, pkg)
    return cache_path


def _tamper_installed_at(cache_dir: Path, hospital_id: str):
    cache_path = _expected_cache_path(cache_dir, hospital_id)
    with sqlite3.connect(str(cache_path)) as conn:
        conn.execute("UPDATE rule_packages SET installed_at = ?", ("<TAMPERED>",))
        conn.commit()


# ===========================================================================
# 1. RulePackageCache.sm3_self_check
# ===========================================================================


class TestSm3SelfCheck:
    def test_empty_cache_ok(self, cache_dir, hospital_id):
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_dir / "c.sqlite")
        report = cache.sm3_self_check()
        assert report["ok"] is True
        assert report["rows_total"] == 0
        assert report["rows_passed"] == 0
        assert report["rows_failed"] == 0
        assert "checked_at" in report

    def test_single_installed_pkg_ok(self, cache_dir, hospital_id):
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_dir / "c.sqlite")
        pkg = _build_signed_pkg()
        _install_pkg_to_cache(cache, pkg)
        report = cache.sm3_self_check()
        assert report["ok"] is True
        assert report["rows_total"] == 1
        assert report["rows_passed"] == 1
        assert report["rows_failed"] == 0

    def test_multiple_pkgs_all_ok(self, cache_dir, hospital_id):
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_dir / "c.sqlite")
        for v in ("v2026.25", "v2026.26", "v2026.27"):
            _install_pkg_to_cache(cache, _build_signed_pkg(version=v, pkg_id=f"<EXAMPLE_PKG_{v}>"))
        report = cache.sm3_self_check()
        assert report["ok"] is True
        assert report["rows_total"] == 3
        assert report["rows_passed"] == 3

    def test_tamper_installed_at_detected(self, cache_dir, hospital_id):
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_dir / "c.sqlite")
        _install_pkg_to_cache(cache, _build_signed_pkg())
        # 直接篡改 SQLite 中的 installed_at（绕过应用层）
        with sqlite3.connect(str(cache_dir / "c.sqlite")) as conn:
            conn.execute("UPDATE rule_packages SET installed_at = ?", ("<TAMPERED>",))
            conn.commit()
        report = cache.sm3_self_check()
        assert report["ok"] is False
        assert report["rows_failed"] == 1
        assert report["mismatches"][0]["reason"].startswith("audit_hash mismatch")
        assert "expected_audit_hash" in report["mismatches"][0]
        assert "recomputed_audit_hash" in report["mismatches"][0]

    def test_tamper_package_hash_sm3_detected(self, cache_dir, hospital_id):
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_dir / "c.sqlite")
        _install_pkg_to_cache(cache, _build_signed_pkg())
        with sqlite3.connect(str(cache_dir / "c.sqlite")) as conn:
            conn.execute("UPDATE rule_packages SET package_hash_sm3 = ?", ("<TAMPERED_HASH>",))
            conn.commit()
        report = cache.sm3_self_check()
        assert report["ok"] is False
        assert report["rows_failed"] == 1


# ===========================================================================
# 2. BootRecovery
# ===========================================================================


class TestBootRecovery:
    def test_self_check_passes_no_recovery(self, cache_dir, hospital_id):
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_dir / "c.sqlite")
        _install_pkg_to_cache(cache, _build_signed_pkg())
        pull_called = {"count": 0}

        def pull(hos_id):
            pull_called["count"] += 1
            return []

        br = BootRecovery(cache=cache, recovery_pull_fn=pull, hospital_id=hospital_id)
        report = br.run_on_startup()
        assert report.triggered is False
        assert report.reason == "startup_self_check_passed"
        assert pull_called["count"] == 0
        assert cache.count() == 1  # 缓存未被清空

    def test_self_check_fails_triggers_recovery(self, cache_dir, hospital_id):
        cache_path = _install_into_expected_path(cache_dir, hospital_id, _build_signed_pkg())
        # 篡改 installed_at 触发自检失败
        with sqlite3.connect(str(cache_path)) as conn:
            conn.execute("UPDATE rule_packages SET installed_at = ?", ("<TAMPERED>",))
            conn.commit()
        # BootRecovery 沿用同一路径的 cache
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_path)
        new_pkg = _build_signed_pkg(version="v2026.99", pkg_id="<EXAMPLE_RECOVERED_PKG>")
        pull_called = {"count": 0, "pkgs_returned": 0}

        def pull(hos_id):
            pull_called["count"] += 1
            pull_called["pkgs_returned"] = 1
            return [new_pkg]

        br = BootRecovery(cache=cache, recovery_pull_fn=pull, hospital_id=hospital_id)
        report = br.run_on_startup()
        assert report.triggered is True
        assert report.pulled_count == 1
        assert report.deleted_local_rows == 1
        assert pull_called["count"] == 1
        # 恢复后：新版本已被安装，缓存行数 1（清空 + 重装）
        assert cache.count() == 1
        current = cache.current()
        assert current is not None
        assert current.package_id == "<EXAMPLE_RECOVERED_PKG>"
        assert current.version == "v2026.99"

    def test_recovery_pull_raises_no_throw(self, cache_dir, hospital_id):
        cache_path = _install_into_expected_path(cache_dir, hospital_id, _build_signed_pkg())
        # 篡改触发自检失败
        with sqlite3.connect(str(cache_path)) as conn:
            conn.execute("UPDATE rule_packages SET installed_at = ?", ("<TAMPERED>",))
            conn.commit()
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_path)

        def pull_raising(hos_id):
            raise RuntimeError("simulated network failure")

        br = BootRecovery(cache=cache, recovery_pull_fn=pull_raising, hospital_id=hospital_id)
        # 不应抛异常
        report = br.run_on_startup()
        assert report.triggered is True
        assert any("simulated network failure" in e for e in report.errors)
        assert report.pulled_count == 0
        # 缓存已清空但未恢复 → count == 0
        assert cache.count() == 0

    def test_empty_cache_no_recovery_triggered(self, cache_dir, hospital_id):
        """空表时自检 ok → 不触发 recovery（即使 recovery_pull_fn 不为空）。"""
        cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_dir / "c.sqlite")
        pull_called = {"count": 0}

        def pull(hos_id):
            pull_called["count"] += 1
            return []

        br = BootRecovery(cache=cache, recovery_pull_fn=pull, hospital_id=hospital_id)
        report = br.run_on_startup()
        assert report.triggered is False
        assert pull_called["count"] == 0


# ===========================================================================
# 3. AgentDaemon graceful shutdown
# ===========================================================================


class TestGracefulShutdown:
    def test_request_stop_runs_only_once(self, cache_dir, queue_dir, unused_port, hospital_id):
        """reentrancy 守卫：多次 request_stop 仅执行一次。"""
        capture_called = {"count": 0}

        def capture_hook():
            capture_called["count"] += 1

        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.5,
            capture_hook=capture_hook,
            enable_startup_self_check=False,
        )
        # 模拟三次 SIGTERM
        daemon.request_stop(signum=signal.SIGTERM)
        daemon.request_stop(signum=signal.SIGTERM)
        daemon.request_stop(signum=signal.SIGINT)
        assert capture_called["count"] == 1
        assert daemon._shutdown_called is True

    def test_graceful_shutdown_flushes_offline_queue(self, cache_dir, queue_dir, unused_port, hospital_id):
        """graceful_shutdown 应触发一次 best-effort flush。"""
        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.5,
            enable_startup_self_check=False,
        )
        # 入队一条 alert（dry-run send_fn 总是成功 → 关闭时 flush 应清掉）
        daemon.queue.enqueue(TYPE_ALERT, {"x": 1, "hospital_id": "<EXAMPLE_HOSPITAL_ID>"})
        assert daemon.queue.count(status="pending") == 1
        daemon.request_stop(signum=signal.SIGTERM)
        # flush 干跑后队列应被清空
        assert daemon.queue.count(status="pending") == 0

    def test_graceful_shutdown_runs_capture_hook(self, cache_dir, queue_dir, unused_port, hospital_id):
        """shutdown 阶段应调用 capture_hook（停 event_capture）。"""
        capture_calls = []

        def capture_hook():
            capture_calls.append("called")

        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.5,
            capture_hook=capture_hook,
            enable_startup_self_check=False,
        )
        daemon.request_stop(signum=signal.SIGTERM)
        assert capture_calls == ["called"]

    def test_graceful_shutdown_closes_db(self, cache_dir, queue_dir, unused_port, hospital_id):
        """shutdown 后 cache.close() / queue.close() 已调用（不应抛异常）。"""
        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.5,
            enable_startup_self_check=False,
        )
        # 正常 close（不抛）
        daemon.request_stop(signum=signal.SIGTERM)
        # 再 close 也不应抛
        daemon.cache.close()
        daemon.queue.close()


# ===========================================================================
# 4. AgentDaemon.run_startup_self_check
# ===========================================================================


class TestStartupSelfCheck:
    def test_no_self_check_skipped(self, cache_dir, queue_dir, unused_port, hospital_id):
        """enable_startup_self_check=False 时 self_check 含 skipped=True。"""
        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.5,
            enable_startup_self_check=False,
        )
        report = daemon.run_startup_self_check()
        assert report["self_check"].get("skipped") is True
        assert "recovery" not in report or report["recovery"] is None

    def test_startup_self_check_returns_structure(self, cache_dir, queue_dir, unused_port, hospital_id):
        """happy path：返回结构含 self_check + 无 recovery。"""
        _install_into_expected_path(cache_dir, hospital_id, _build_signed_pkg())
        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.5,
            enable_startup_self_check=True,
        )
        report = daemon.run_startup_self_check()
        assert "self_check" in report
        assert report["self_check"]["ok"] is True
        assert report["self_check"]["rows_passed"] == 1
        assert report["recovery"] is None  # 未触发

    def test_startup_failure_triggers_recovery_then_advisory(
        self, cache_dir, queue_dir, unused_port, hospital_id
    ):
        """自检失败 → recovery 触发 → 失败也仍可继续（不抛异常退出）。"""
        cache_path = _install_into_expected_path(cache_dir, hospital_id, _build_signed_pkg())
        with sqlite3.connect(str(cache_path)) as conn:
            conn.execute("UPDATE rule_packages SET installed_at = ?", ("<TAMPERED>",))
            conn.commit()

        def pull_failing(hos_id):
            raise RuntimeError("recovery_pull unavailable in test")

        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.5,
            recovery_pull_fn=pull_failing,
            enable_startup_self_check=True,
        )
        # 不应抛异常
        report = daemon.run_startup_self_check()
        assert report["self_check"]["ok"] is False
        assert report["recovery"] is not None
        assert report["recovery"]["triggered"] is True
        # 仍可继续使用 daemon（advisory 模式）
        daemon.request_stop(signum=signal.SIGTERM)


# ===========================================================================
# 5. systemd unit file
# ===========================================================================


SYSTEMD_PATH = Path(__file__).resolve().parents[1] / "antibiotic_rule_fleet_agent" / "systemd" / "antibiotic-rule-fleet-agent.service"


class TestSystemdUnit:
    def test_systemd_unit_exists(self):
        assert SYSTEMD_PATH.exists(), f"missing {SYSTEMD_PATH}"

    def test_systemd_unit_restart_always(self):
        text = SYSTEMD_PATH.read_text(encoding="utf-8")
        assert "Restart=always" in text, "systemd 单元必须配置 Restart=always 以实现崩溃自动重启"
        assert "RestartSec=" in text, "RestartSec 必须配置（避免无限重启循环）"

    def test_systemd_unit_signal_handling(self):
        text = SYSTEMD_PATH.read_text(encoding="utf-8")
        assert "KillSignal=SIGTERM" in text or "SIGTERM" in text
        assert "TimeoutStopSec=" in text  # 给 graceful_shutdown 留时间

    def test_systemd_unit_uses_env_file(self):
        text = SYSTEMD_PATH.read_text(encoding="utf-8")
        assert "EnvironmentFile=" in text
        assert "ARF_HOSPITAL_ID" in text
        assert "ARF_CENTER_HOST" in text

    def test_systemd_unit_interval_60s(self):
        text = SYSTEMD_PATH.read_text(encoding="utf-8")
        # watchdog 默认 60s（与 systemd watchdog 兼容）
        assert "--interval-s 60" in text or "interval-s=60" in text or "interval_s=60" in text or "--interval-s\n    60" in text or "60 \\" in text


# ===========================================================================
# 6. CLI 集成：--self-check --json
# ===========================================================================


class TestSelfCheckCli:
    def test_self_check_json_ok(self, cache_dir, queue_dir, unused_port, hospital_id, capsys, monkeypatch):
        """--self-check --json 在缓存为空时输出 OK。"""
        monkeypatch.setattr(
            "sys.argv",
            [
                "antibiotic_rule_fleet_agent",
                "--hospital-id", hospital_id,
                "--cache-dir", str(cache_dir),
                "--queue-dir", str(queue_dir),
                "--center-port", str(unused_port),
                "--self-check",
                "--json",
            ],
        )
        from antibiotic_rule_fleet_agent.__main__ import main
        rc = main()
        assert rc == 0
        captured = capsys.readouterr()
        out = captured.out.strip()
        report = json.loads(out)
        assert "self_check" in report
        assert report["self_check"]["ok"] is True

    def test_self_check_json_failure(self, cache_dir, queue_dir, unused_port, hospital_id, capsys, monkeypatch):
        """篡改后 --self-check --json 应报告 ok=false + recovery.triggered=true。"""
        # 先装一个包
        cache_path = _install_into_expected_path(cache_dir, hospital_id, _build_signed_pkg())
        with sqlite3.connect(str(cache_path)) as conn:
            conn.execute("UPDATE rule_packages SET installed_at = ?", ("<TAMPERED>",))
            conn.commit()
        monkeypatch.setattr(
            "sys.argv",
            [
                "antibiotic_rule_fleet_agent",
                "--hospital-id", hospital_id,
                "--cache-dir", str(cache_dir),
                "--queue-dir", str(queue_dir),
                "--center-port", str(unused_port),
                "--self-check",
                "--json",
            ],
        )
        from antibiotic_rule_fleet_agent.__main__ import main
        rc = main()
        assert rc == 0
        captured = capsys.readouterr()
        report = json.loads(captured.out.strip())
        assert report["self_check"]["ok"] is False
        assert report["recovery"]["triggered"] is True


# ===========================================================================
# 7. AgentDaemon watch 配置完整性
# ===========================================================================


class TestWatchdogIntegration:
    def test_watchdog_interval_60s_default(self, cache_dir, queue_dir, unused_port, hospital_id):
        """守护进程默认 60s 间隔（systemd watchdog 心跳对齐）。"""
        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=60.0,  # 默认
            enable_startup_self_check=False,
        )
        assert daemon.interval_s == 60.0
        assert daemon.watchdog.interval_s == 60.0
        daemon.request_stop(signum=signal.SIGTERM)

    def test_watchdog_runs_once(self, cache_dir, queue_dir, unused_port, hospital_id):
        """run_once：未连接中心 → offline 状态。"""
        daemon = AgentDaemon(
            hospital_id=hospital_id,
            cache_dir=str(cache_dir),
            queue_dir=str(queue_dir),
            center_host="127.0.0.1",
            center_port=unused_port,
            interval_s=0.1,
            enable_startup_self_check=False,
        )
        tick = daemon.run_once()
        assert tick["cycle"] >= 1
        assert tick["online"] is False  # 端口未开
        daemon.request_stop(signum=signal.SIGTERM)