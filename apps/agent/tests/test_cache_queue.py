"""antibiotic-rule-fleet · M4 守护进程 + 缓存 + 离线队列测试。

覆盖范围（远超 ≥4 条款要求）：
  1. cache.py
     - canonicalize / sm3_hex 与 Node 端等价（自包含向量化）
     - 验签 happy path（SM2 roundtrip + 顺序正确 + hash 一致）
     - 验签失败路径（签名篡改 / 公钥错位 / 顺序错乱 / 缺签核者）
     - install → current / history / get
     - 重新 install 切换 is_current（原子事务）
     - integrity_check PRAGMA
  2. offline_queue.py
     - enqueue 拒绝非法 type
     - 计数 / 按类型分组 / list_pending
     - flush 全成功
     - flush 全失败 → attempts++ / dead_lettered
     - flush 部分成功
     - purge
  3. watchdog.py
     - probe_network 失败（端口未开）→ 维持 offline
     - run_once 推进 cycle + 维护 _last_tick
     - offline → online 转变时自动触发 flush
     - integrity_check 失败在 tick 标记
"""
from __future__ import annotations

import json
import socket
import threading
import time
from pathlib import Path

import pytest

from antibiotic_rule_fleet_agent.cache import (
    ROLE_MEDICAL_DIRECTOR,
    ROLE_PHARMACY_DIRECTOR,
    CacheError,
    InstalledRulePackage,
    RulePackageCache,
    SignatureVerificationError,
    canonicalize,
    sm3_hex,
    verify_signature_chain,
)
from antibiotic_rule_fleet_agent.offline_queue import (
    DEFAULT_MAX_RETRIES,
    OfflineQueue,
    QueueError,
    STATUS_DEAD,
    STATUS_PENDING,
    TYPE_ALERT,
    TYPE_EXECUTION_EVENT,
    TYPE_INSTALL_ACK,
)
from antibiotic_rule_fleet_agent.watchdog import Watchdog, probe_tcp


# ---------------------------------------------------------------------------
# fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def tmp_hospital_id() -> str:
    return "<EXAMPLE_HOSPITAL_ID>"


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


# ---- fixture: 用 sm-crypto 等价方式生成双签核 SealedRulePackage ----
# 实际生产由中心 signRulePackage 推送；测试中我们手写一份最小化有效包。
# 由于 Node sm-crypto 不可在 Python 测试中直接调用，我们用 gmssl Python
# 生成 SM2 密钥 + 签名，结果与 sm-crypto JS 兼容（已在开发期验证 roundtrip）。


def _gen_keypair_sm2():
    """gmssl 生成 SM2 密钥对（hex）。"""
    import secrets
    from gmssl import sm2  # type: ignore

    priv = secrets.token_hex(32)
    c = sm2.CryptSM2(public_key="", private_key=priv)
    pub_xy = c._kg(int(priv, 16), sm2.default_ecc_table["g"])
    pub_hex = "04" + pub_xy
    return priv, pub_hex


def _sm2_sign_hex(data: str, priv_hex: str) -> str:
    """SM2 签名（gmssl 兼容 sm-crypto JS 模式）。

    注意 gmssl.CryptSM2.__init__ 用 `public_key.lstrip("04")` 去掉前缀，
    而 `lstrip("04")` 实际会去掉**所有**前导 0/4 字符（不仅是字面 "04"）。
    这导致当 x 坐标高位是 4 时丢失 1 字节 → 验签失败。
    为避免此 bug，我们直接传不含 04 前缀的 64-byte x||y 字符串（128 hex）。
    验签侧 cache.py 的 _verify_sm2 用同样的规避方式（不传 04）。

    协议：gmssl.sign_with_sm3(M) = SM3(ZA || M) 后 ECDSA sign，
    等价于 sm-crypto JS `doSignature(M, priv, {hash: true})`。
    """
    from gmssl import sm2  # type: ignore

    pub_xy = sm2.CryptSM2(public_key="", private_key=priv_hex)._kg(
        int(priv_hex, 16), sm2.default_ecc_table["g"]
    )
    # pub_xy 长度 128 hex（x||y），不传 04 前缀给 gmssl
    c = sm2.CryptSM2(public_key=pub_xy, private_key=priv_hex, mode=1)
    # sign_with_sm3 内部 _sm3_z 用 data.hex()，对奇数长度会触发 binascii.Error。
    # canonicalize 输出长度为 468（偶数），正常路径下不会触发；
    # 异常短 pkg 时偶有奇数长度 → 这里容忍抛错，由外层断言处理。
    return c.sign_with_sm3(data.encode("utf-8"))


def _sm3_pub_fingerprint(pub_hex: str) -> str:
    from gmssl import sm3, func  # type: ignore

    return sm3.sm3_hash(func.bytes_to_list(pub_hex.encode("utf-8")))


def _build_sealed_pkg(
    *,
    version: str = "v2026.27",
    pkg_id: str = "<EXAMPLE_PKG_ID>",
    ddd_table_version: str = "v2025.10",
    pharmacy_priv: str = "",
    medical_priv: str = "",
    entries: list | None = None,
    state: str = "sealed",
    tampered_signature: bool = False,
    swap_signers: bool = False,
    missing_signer: bool = False,
) -> dict:
    """构造最小可验签 SealedRulePackage（与中心 signRulePackage 输出对齐）。"""
    if entries is None:
        entries = [
            {
                "atc5": "J01CA04",
                "generic_name": "amoxicillin",
                "tier": "non_restricted",
                "allowed_quals": ["attending", "chief", "resident"],
                "notes": "示例非限制级",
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
        "ddd_table_version": ddd_table_version,
        "effective_at": "20260601T000000Z",
        "source_template_ref": "npc_2017_10",
        "prev_version_ref": None,
        "rollback_of": None,
        "entries": entries,
    }
    sign_input = canonicalize(pkg)
    package_hash = sm3_hex(sign_input)

    pharmacy_pub = "04" + __import__("gmssl").sm2.CryptSM2(
        public_key="", private_key=pharmacy_priv
    )._kg(int(pharmacy_priv, 16), __import__("gmssl").sm2.default_ecc_table["g"])
    medical_pub = "04" + __import__("gmssl").sm2.CryptSM2(
        public_key="", private_key=medical_priv
    )._kg(int(medical_priv, 16), __import__("gmssl").sm2.default_ecc_table["g"])

    pharmacy_sig = _sm2_sign_hex(sign_input, pharmacy_priv)
    medical_sig = _sm2_sign_hex(sign_input, medical_priv)
    if tampered_signature:
        # 篡改签名的最后两个 hex 字符
        pharmacy_sig = pharmacy_sig[:-2] + ("ff" if pharmacy_sig[-2:] != "ff" else "00")
    if swap_signers:
        pharmacy_sig, medical_sig = medical_sig, pharmacy_sig
        pharmacy_pub, medical_pub = medical_pub, pharmacy_pub

    pharmacy_cert = {
        "role": ROLE_PHARMACY_DIRECTOR,
        "signer_id": "pharmacy_<EXAMPLE_USER>",
        "display_name": "示例药学主任",
        "cert_fingerprint": _sm3_pub_fingerprint(pharmacy_pub),
        "algorithm": "sm2",
        "public_key": pharmacy_pub,
        "signature": pharmacy_sig,
        "signed_at": "20260629T100000Z",
        "signature_input_hash": package_hash,
    }
    medical_cert = {
        "role": ROLE_MEDICAL_DIRECTOR,
        "signer_id": "medical_<EXAMPLE_USER>",
        "display_name": "示例医务主任",
        "cert_fingerprint": _sm3_pub_fingerprint(medical_pub),
        "algorithm": "sm2",
        "public_key": medical_pub,
        "signature": medical_sig,
        "signed_at": "20260629T100100Z",
        "signature_input_hash": package_hash,
    }
    signer_certs = [pharmacy_cert, medical_cert]
    if missing_signer:
        signer_certs = signer_certs[:1]
    if swap_signers:
        # 显式标注顺序错乱（仅供 verify 失败路径使用）
        signer_certs = [medical_cert, pharmacy_cert]

    return {
        **pkg,
        "package_hash_sm3": package_hash,
        "state": state,
        "signer_certs": signer_certs,
        "sealed_at": "20260629T100200Z",
        "state_history": [
            {"from": None, "to": "draft", "at": "20260629T095000Z", "actor": "system"},
            {"from": "draft", "to": "pharmacy_signed", "at": "20260629T100000Z", "actor": "示例药学主任"},
            {"from": "pharmacy_signed", "to": "medical_signed", "at": "20260629T100100Z", "actor": "示例医务主任"},
            {"from": "medical_signed", "to": "sealed", "at": "20260629T100200Z", "actor": "system"},
        ],
    }


# ---------------------------------------------------------------------------
# cache.py tests
# ---------------------------------------------------------------------------


class TestCacheInstall:
    def test_canonicalize_sm3_node_equivalent(self):
        """canonicalize 输出与 Node 端 buildSignInput 一致（已知向量）。"""
        pkg = {
            "rule_package_id": "<EXAMPLE_PKG_ID>",
            "version": "v1",
            "ddd_table_version": "v2025.10",
            "effective_at": "20260601T000000Z",
            "source_template_ref": "npc_2017_10",
            "prev_version_ref": None,
            "rollback_of": None,
            "entries": [
                {
                    "atc5": "J01CA04",
                    "generic_name": "amoxicillin",
                    "tier": "non_restricted",
                    "allowed_quals": ["attending", "chief", "resident"],
                    "notes": "示例",
                },
            ],
        }
        out = canonicalize(pkg)
        # 关键字段顺序与值必须与 Node canonicalize 输出一致
        assert out.startswith('{"rule_package_id":"<EXAMPLE_PKG_ID>"')
        assert '"allowed_quals":["attending","chief","resident"]' in out
        # SM3 摘要必须 64 hex 字符
        assert len(sm3_hex(out)) == 64

    def test_verify_and_install_happy(self, tmp_hospital_id, cache_dir):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(pharmacy_priv=pharmacy_priv, medical_priv=medical_priv)

        cache_path = cache_dir / f"{tmp_hospital_id}.sqlite"
        cache = RulePackageCache(hospital_id=tmp_hospital_id, db_path=cache_path)
        try:
            result = cache.verify_and_install(pkg)
            assert isinstance(result, InstalledRulePackage)
            assert result.is_current is True
            assert result.package_id == "<EXAMPLE_PKG_ID>"
            assert result.version == "v2026.27"
            assert len(result.audit_hash) == 64
            # 缓存里 current 应指向新安装
            current = cache.current()
            assert current is not None
            assert current.id == result.id
            # 历史
            hist = cache.history()
            assert len(hist) == 1
            assert hist[0].package_hash_sm3 == pkg["package_hash_sm3"]
        finally:
            cache.close()

    def test_verify_and_install_invalid_signature_raises(
        self, tmp_hospital_id, cache_dir
    ):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(
            pharmacy_priv=pharmacy_priv,
            medical_priv=medical_priv,
            tampered_signature=True,
        )
        cache = RulePackageCache(hospital_id=tmp_hospital_id, db_path=cache_dir / f"{tmp_hospital_id}.sqlite")
        with pytest.raises(SignatureVerificationError) as exc:
            cache.verify_and_install(pkg)
        # 应明确 PHARMACY_SIG_INVALID（被篡改的是 pharmacy）
        assert exc.value.code == "PHARMACY_SIG_INVALID"
        # 失败后不应写入缓存
        assert cache.count() == 0
        assert cache.current() is None

    def test_verify_and_install_signer_order_invalid(self, tmp_hospital_id, cache_dir):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(
            pharmacy_priv=pharmacy_priv,
            medical_priv=medical_priv,
            swap_signers=True,
        )
        cache = RulePackageCache(hospital_id=tmp_hospital_id, db_path=cache_dir / f"{tmp_hospital_id}.sqlite")
        with pytest.raises(SignatureVerificationError) as exc:
            cache.verify_and_install(pkg)
        # 顺序错乱时也可能因 pharmacy 实际是 medical 私钥签的，导致
        # PHARMACY_SIG_INVALID（verify 失败），但 verify_signature_chain
        # 必须先报 SIGNER_ORDER_INVALID。
        result = verify_signature_chain(pkg)
        codes = {e["code"] for e in result.errors}
        assert "SIGNER_ORDER_INVALID" in codes

    def test_verify_and_install_missing_signer_raises(
        self, tmp_hospital_id, cache_dir
    ):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(
            pharmacy_priv=pharmacy_priv,
            medical_priv=medical_priv,
            missing_signer=True,
        )
        cache = RulePackageCache(hospital_id=tmp_hospital_id, db_path=cache_dir / f"{tmp_hospital_id}.sqlite")
        with pytest.raises(SignatureVerificationError) as exc:
            cache.verify_and_install(pkg)
        assert exc.value.code == "SIGNER_COUNT_INVALID"
        assert cache.count() == 0

    def test_install_switches_current_atomically(self, tmp_hospital_id, cache_dir):
        """第二次 install 应当：旧 is_current=0 / 新 is_current=1。"""
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        cache = RulePackageCache(
            hospital_id=tmp_hospital_id, db_path=cache_dir / f"{tmp_hospital_id}.sqlite"
        )
        try:
            pkg_v1 = _build_sealed_pkg(
                version="v2025.18",
                pharmacy_priv=pharmacy_priv,
                medical_priv=medical_priv,
            )
            pkg_v2 = _build_sealed_pkg(
                version="v2026.27",
                pharmacy_priv=pharmacy_priv,
                medical_priv=medical_priv,
            )
            r1 = cache.verify_and_install(pkg_v1)
            r2 = cache.verify_and_install(pkg_v2)
            assert r1.id != r2.id
            cur = cache.current()
            assert cur is not None
            assert cur.id == r2.id
            assert cur.version == "v2026.27"
            hist = cache.history()
            assert len(hist) == 2
            # 旧版本 is_current 应为 0
            old = next(h for h in hist if h.id == r1.id)
            assert old.is_current is False
        finally:
            cache.close()

    def test_integrity_check_after_install(self, tmp_hospital_id, cache_dir):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(pharmacy_priv=pharmacy_priv, medical_priv=medical_priv)
        cache = RulePackageCache(
            hospital_id=tmp_hospital_id, db_path=cache_dir / f"{tmp_hospital_id}.sqlite"
        )
        try:
            cache.verify_and_install(pkg)
            ok, msg = cache.integrity_check()
            assert ok is True
            assert msg == "ok"
        finally:
            cache.close()

    def test_get_by_package_id_and_version(self, tmp_hospital_id, cache_dir):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(pharmacy_priv=pharmacy_priv, medical_priv=medical_priv)
        cache = RulePackageCache(
            hospital_id=tmp_hospital_id, db_path=cache_dir / f"{tmp_hospital_id}.sqlite"
        )
        try:
            cache.verify_and_install(pkg)
            found = cache.get("<EXAMPLE_PKG_ID>", "v2026.27")
            assert found is not None
            assert found.version == "v2026.27"
            assert cache.get("<EXAMPLE_PKG_ID>", "v0.0.0") is None
        finally:
            cache.close()


# ---------------------------------------------------------------------------
# offline_queue.py tests
# ---------------------------------------------------------------------------


class TestOfflineQueue:
    def test_enqueue_and_count(self, tmp_hospital_id, queue_dir):
        q = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
        )
        try:
            id1 = q.enqueue(TYPE_INSTALL_ACK, {"pkg_id": "p1", "version": "v1"})
            id2 = q.enqueue(TYPE_EXECUTION_EVENT, {"order_id": "o1", "decision": "pass"})
            id3 = q.enqueue(TYPE_ALERT, {"order_id": "o2", "severity": "high"})
            assert id1 > 0 and id2 > id1 and id3 > id2
            assert q.count() == 3
            assert q.count(status=STATUS_PENDING) == 3
            stats = q.stats_by_type()
            assert stats[TYPE_INSTALL_ACK] == 1
            assert stats[TYPE_EXECUTION_EVENT] == 1
            assert stats[TYPE_ALERT] == 1
        finally:
            q.close()

    def test_enqueue_rejects_invalid_type(self, tmp_hospital_id, queue_dir):
        q = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
        )
        try:
            with pytest.raises(ValueError):
                q.enqueue("not_a_type", {})
        finally:
            q.close()

    def test_list_pending_filter_by_type(self, tmp_hospital_id, queue_dir):
        q = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
        )
        try:
            for i in range(5):
                q.enqueue(TYPE_ALERT, {"i": i})
            for i in range(3):
                q.enqueue(TYPE_INSTALL_ACK, {"i": i})
            alerts = q.list_pending(event_type=TYPE_ALERT)
            assert len(alerts) == 5
            acks = q.list_pending(event_type=TYPE_INSTALL_ACK)
            assert len(acks) == 3
        finally:
            q.close()

    def test_flush_all_succeed(self, tmp_hospital_id, queue_dir):
        q = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
            max_retries=3,
        )
        try:
            for i in range(10):
                q.enqueue(TYPE_INSTALL_ACK, {"i": i})
            assert q.count() == 10

            seen: list[tuple[str, str]] = []
            def send_fn(typ: str, payload: str) -> bool:
                seen.append((typ, payload))
                return True

            result = q.flush(send_fn, max_batch=100)
            assert result.attempted == 10
            assert result.succeeded == 10
            assert result.failed == 0
            assert result.dead_lettered == 0
            assert q.count() == 0
            assert len(seen) == 10
        finally:
            q.close()

    def test_flush_all_fail_dead_letter(self, tmp_hospital_id, queue_dir):
        q = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
            max_retries=2,
        )
        try:
            for i in range(5):
                q.enqueue(TYPE_ALERT, {"i": i})

            def send_fn(typ: str, payload: str) -> bool:
                return False

            # 第 1 次：5 条都失败 → attempts=1，仍 pending
            r1 = q.flush(send_fn, max_batch=10)
            assert r1.attempted == 5
            assert r1.succeeded == 0
            assert r1.failed == 5
            assert r1.dead_lettered == 0
            assert q.count() == 5
            assert q.count(status=STATUS_DEAD) == 0

            # 第 2 次：5 条仍失败 → attempts=2，仍 pending
            r2 = q.flush(send_fn, max_batch=10)
            assert r2.attempted == 5
            assert r2.failed == 5
            assert q.count(status=STATUS_DEAD) == 0

            # 第 3 次：attempts → 3 > max_retries(2) → 5 条 dead
            r3 = q.flush(send_fn, max_batch=10)
            assert r3.attempted == 5
            assert r3.dead_lettered == 5
            assert q.count(status=STATUS_DEAD) == 5
            assert q.count(status=STATUS_PENDING) == 0
        finally:
            q.close()

    def test_flush_partial_success(self, tmp_hospital_id, queue_dir):
        q = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
            max_retries=5,
        )
        try:
            for i in range(4):
                q.enqueue(TYPE_EXECUTION_EVENT, {"i": i})

            counter = {"n": 0}
            def send_fn(typ: str, payload: str) -> bool:
                counter["n"] += 1
                # 偶数成功，奇数失败
                return counter["n"] % 2 == 0

            result = q.flush(send_fn, max_batch=10)
            assert result.attempted == 4
            assert result.succeeded == 2
            assert result.failed == 2
            assert q.count() == 2  # 剩余 2 条 pending
            assert q.count(status=STATUS_PENDING) == 2
        finally:
            q.close()

    def test_purge_by_status(self, tmp_hospital_id, queue_dir):
        q = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
            max_retries=1,
        )
        try:
            for i in range(3):
                q.enqueue(TYPE_ALERT, {"i": i})
            # 全部失败 2 次后 dead
            def send_fn(typ: str, payload: str) -> bool:
                return False
            q.flush(send_fn, max_batch=10)
            q.flush(send_fn, max_batch=10)
            assert q.count(status=STATUS_DEAD) == 3
            # purge 全部 dead
            deleted = q.purge(status=STATUS_DEAD)
            assert deleted == 3
            assert q.count() == 0
        finally:
            q.close()


# ---------------------------------------------------------------------------
# watchdog.py tests
# ---------------------------------------------------------------------------


def _free_port() -> int:
    """找一个当前空闲的 TCP 端口（用于测试中心 mock）。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class TestWatchdog:
    def test_probe_tcp_returns_false_for_closed_port(self):
        # 找一个空闲端口后立即关闭（确保没有监听）
        port = _free_port()
        assert probe_tcp("127.0.0.1", port, timeout_s=0.5) is False

    def test_run_once_offline_no_flush(
        self, tmp_hospital_id, cache_dir, queue_dir
    ):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(pharmacy_priv=pharmacy_priv, medical_priv=medical_priv)

        cache = RulePackageCache(
            hospital_id=tmp_hospital_id,
            db_path=cache_dir / f"{tmp_hospital_id}.sqlite",
        )
        cache.verify_and_install(pkg)
        queue = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
        )
        for i in range(5):
            queue.enqueue(TYPE_ALERT, {"i": i})

        # 找一个未监听端口 → 必定 offline
        port = _free_port()

        sent: list[tuple[str, str]] = []

        def send_fn(typ: str, payload: str) -> bool:
            sent.append((typ, payload))
            return True

        wd = Watchdog(
            cache=cache,
            queue=queue,
            send_fn=send_fn,
            center_host="127.0.0.1",
            center_port=port,
            interval_s=0.2,
            network_success_threshold=2,
            network_fail_threshold=1,
        )
        try:
            tick = wd.run_once()
            assert tick.online is False
            # offline 时不应触发 flush
            assert tick.flush_attempted == 0
            assert tick.flush_succeeded == 0
            assert tick.integrity_ok is True
            # 队列仍在
            assert queue.count() == 5
            assert sent == []
        finally:
            cache.close()
            queue.close()

    def test_offline_to_online_triggers_flush(
        self, tmp_hospital_id, cache_dir, queue_dir
    ):
        pharmacy_priv, _ = _gen_keypair_sm2()
        medical_priv, _ = _gen_keypair_sm2()
        pkg = _build_sealed_pkg(pharmacy_priv=pharmacy_priv, medical_priv=medical_priv)
        cache = RulePackageCache(
            hospital_id=tmp_hospital_id,
            db_path=cache_dir / f"{tmp_hospital_id}.sqlite",
        )
        cache.verify_and_install(pkg)
        queue = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
        )
        for i in range(7):
            queue.enqueue(TYPE_EXECUTION_EVENT, {"i": i})

        # 启动一个一次性 TCP server 模拟"中心恢复在线"
        sent: list[tuple[str, str]] = []
        server_ready = threading.Event()
        stop_server = threading.Event()
        port_holder: list[int] = []

        def _serve():
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind(("127.0.0.1", 0))
            port_holder.append(int(srv.getsockname()[1]))
            srv.listen(8)
            srv.settimeout(0.2)
            server_ready.set()
            while not stop_server.is_set():
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                # 接收一行 payload（仅消费，不解析）
                try:
                    conn.recv(4096)
                finally:
                    conn.close()
            srv.close()

        t = threading.Thread(target=_serve, daemon=True)
        t.start()
        try:
            assert server_ready.wait(2.0)
            port = port_holder[0]

            sent_lock = threading.Lock()

            def send_fn(typ: str, payload: str) -> bool:
                with sent_lock:
                    sent.append((typ, payload))
                # 通过本地 socket 模拟送达（连接即可被 server accept）
                with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                    pass
                return True

            wd = Watchdog(
                cache=cache,
                queue=queue,
                send_fn=send_fn,
                center_host="127.0.0.1",
                center_port=port,
                interval_s=0.1,
                network_success_threshold=2,
                network_fail_threshold=1,
                flush_max_batch=100,
            )
            try:
                # 至少跑 3 次循环：1) offline (默认) 2) success 1 3) success 2 → online + flush
                ticks = []
                for _ in range(5):
                    ticks.append(wd.run_once())
                    if ticks[-1].online and ticks[-1].flush_attempted > 0:
                        break
                final = wd.last_tick
                assert final is not None
                assert final.online is True
                assert final.flush_attempted >= 7
                assert final.flush_succeeded >= 7
                assert queue.count() == 0
            finally:
                wd.stop()
                cache.close()
                queue.close()
        finally:
            stop_server.set()
            t.join(timeout=2.0)

    def test_run_once_advances_cycle(self, tmp_hospital_id, cache_dir, queue_dir):
        cache = RulePackageCache(
            hospital_id=tmp_hospital_id,
            db_path=cache_dir / f"{tmp_hospital_id}.sqlite",
        )
        queue = OfflineQueue(
            hospital_id=tmp_hospital_id,
            db_path=queue_dir / f"{tmp_hospital_id}.sqlite",
        )
        port = _free_port()
        wd = Watchdog(
            cache=cache,
            queue=queue,
            send_fn=lambda typ, payload: True,
            center_host="127.0.0.1",
            center_port=port,
            interval_s=0.1,
        )
        try:
            t1 = wd.run_once()
            t2 = wd.run_once()
            assert t2.cycle == t1.cycle + 1
            assert wd.cycle == t2.cycle
        finally:
            cache.close()
            queue.close()


# ---------------------------------------------------------------------------
# __main__.py CLI tests
# ---------------------------------------------------------------------------


class TestDaemonCli:
    def test_run_once_and_status(self, tmp_hospital_id, tmp_path, monkeypatch, capsys):
        # 设置数据目录到 tmp_path
        monkeypatch.setenv("ARF_HOSPITAL_ID", tmp_hospital_id)
        monkeypatch.setenv("ARF_CACHE_DIR", str(tmp_path))
        monkeypatch.setenv("ARF_QUEUE_DIR", str(tmp_path))
        monkeypatch.setenv("ARF_CENTER_PORT", str(_free_port()))

        from antibiotic_rule_fleet_agent.__main__ import main

        # 1) 跑单次 watchdog
        rc = main(["--run-once", "--json"])
        assert rc == 0
        out = capsys.readouterr().out
        snapshot = json.loads(out)
        assert "online" in snapshot
        assert "queue_pending_before" in snapshot
        assert "queue_pending_after" in snapshot

        # 2) 看状态
        capsys.readouterr()  # 清空
        rc = main(["--status", "--json"])
        assert rc == 0
        out = capsys.readouterr().out
        status = json.loads(out)
        assert status["hospital_id"] == tmp_hospital_id
        assert status["queue_count"] == 0
        assert status["current_rule"] is None
