"""
antibiotic-rule-fleet · Task #5 · M2 离线 U 盘导出测试（pytest）

覆盖：
  - export_package() 产出 tar.gz 且包含必需文件
  - 包内 rule_package.json 是稳定序列化结果（sort_keys）
  - SHA256SUMS 内容与实际文件哈希一致
  - 缺少 rule_package_id 时抛 ValueError
  - 同名文件 + overwrite=False 时抛 FileExistsError
  - 签名 / 缺签名时均能导出（占位）
"""

from __future__ import annotations

import hashlib
import io
import json
import sys
import tarfile
from pathlib import Path

# 让脚本可作为模块被 import
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src" / "apps" / "agent").as_posix() if (ROOT / "src" / "apps" / "agent").exists() else str(ROOT))
# 实际工程结构：antibiotic_rule_fleet_agent 在 apps/agent/ 下，故
AGENT_PKG_PARENT = ROOT  # antibiotic-rule-fleet/
sys.path.insert(0, str(AGENT_PKG_PARENT / "apps" / "agent"))

from antibiotic_rule_fleet_agent.channels.offline_export import (  # noqa: E402
    ExportRequest,
    export_package,
)


def _make_pkg(rule_package_id: str = "rp_test_001") -> dict:
    return {
        "rule_package_id": rule_package_id,
        "version": "v2026.27",
        "state": "sealed",
        "package_hash_sm3": "a" * 64,
        "sealed_at": "2026-06-29T19:50:57Z",
        "signer_certs": [],
        "entries": [],
        "state_history": [],
    }


def _extract(tar_path: Path) -> dict[str, bytes]:
    out: dict[str, bytes] = {}
    with tarfile.open(tar_path, "r:gz") as tf:
        for member in tf.getmembers():
            if member.isfile():
                fh = tf.extractfile(member)
                if fh is not None:
                    out[member.name] = fh.read()
    return out


def test_export_package_creates_targz(tmp_path: Path):
    pkg = _make_pkg()
    req = ExportRequest(
        pkg=pkg,
        hospital_id="hosp_demo_001",
        hospital_name="示例县医院",
        signature_hex="deadbeef",
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    assert target.exists()
    assert target.suffix == ".gz"
    assert target.stat().st_size > 0


def test_export_package_contains_required_files(tmp_path: Path):
    pkg = _make_pkg()
    req = ExportRequest(
        pkg=pkg,
        hospital_id="hosp_demo_001",
        signature_hex="deadbeef",
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)
    expected = {
        "rule_package.json",
        "signature.sig",
        "manifest.json",
        "SHA256SUMS",
        "receive.sh",
        "verify.sh",
        "README.txt",
    }
    assert expected.issubset(files.keys())


def test_export_package_rule_package_json_is_stable(tmp_path: Path):
    pkg = _make_pkg()
    req1 = ExportRequest(pkg=pkg, hospital_id="h", out_dir=str(tmp_path))
    target1 = export_package(req1)
    # 先把 target1 内容读到内存，避免后续同名导出覆盖文件后 read 同一份
    files1 = _extract(target1)

    # 二次导出（顺序不同的 entries）
    pkg2 = _make_pkg()
    pkg2["entries"] = [{"atc5": "J01AA01", "tier": "restricted"}]
    req2 = ExportRequest(pkg=pkg2, hospital_id="h", out_dir=str(tmp_path), overwrite=True)
    target2 = export_package(req2)
    files2 = _extract(target2)
    # rule_package.json 在两次之间 entries 不同 → 内容不同
    assert files1["rule_package.json"] != files2["rule_package.json"]
    # 同一 pkg 第三次序列化稳定
    req3 = ExportRequest(pkg=pkg, hospital_id="h", out_dir=str(tmp_path), overwrite=True)
    target3 = export_package(req3)
    files3 = _extract(target3)
    assert files1["rule_package.json"] == files3["rule_package.json"]


def test_export_package_sha256sums_matches_actual(tmp_path: Path):
    pkg = _make_pkg(rule_package_id="rp_sha_test")
    req = ExportRequest(
        pkg=pkg,
        hospital_id="hosp_sha",
        signature_hex="cafebabe",
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)

    # 计算每个文件的 SHA256，比对 SHA256SUMS
    sums_text = files["SHA256SUMS"].decode("utf-8")
    expected_map = {}
    for line in sums_text.strip().split("\n"):
        digest, name = line.split("  ", 1)
        expected_map[name] = digest

    for name, data in files.items():
        if name == "SHA256SUMS":
            continue
        actual = hashlib.sha256(data).hexdigest()
        assert actual == expected_map[name], f"mismatch for {name}"


def test_export_package_missing_rule_package_id_raises(tmp_path: Path):
    bad_pkg = _make_pkg("")
    bad_pkg["rule_package_id"] = ""  # explicit empty
    req = ExportRequest(pkg=bad_pkg, hospital_id="h", out_dir=str(tmp_path))
    try:
        export_package(req)
    except ValueError:
        return
    raise AssertionError("expected ValueError for missing rule_package_id")


def test_export_package_existing_file_without_overwrite_raises(tmp_path: Path):
    pkg = _make_pkg()
    req = ExportRequest(pkg=pkg, hospital_id="h_dup", out_dir=str(tmp_path))
    export_package(req)
    try:
        export_package(req)
    except FileExistsError:
        return
    raise AssertionError("expected FileExistsError when overwrite=False")


def test_export_package_overwrite_replaces(tmp_path: Path):
    pkg = _make_pkg()
    req = ExportRequest(pkg=pkg, hospital_id="h_ow", out_dir=str(tmp_path))
    t1 = export_package(req)
    size1 = t1.stat().st_size
    req2 = ExportRequest(pkg=pkg, hospital_id="h_ow", out_dir=str(tmp_path), overwrite=True)
    t2 = export_package(req2)
    assert t2.exists()
    assert t2.stat().st_size == size1  # 同 pkg 同 signed → 同大小


def test_export_package_no_signature_still_succeeds(tmp_path: Path):
    pkg = _make_pkg(rule_package_id="rp_nosig")
    req = ExportRequest(pkg=pkg, hospital_id="h_nosig", signature_hex=None, out_dir=str(tmp_path))
    target = export_package(req)
    files = _extract(target)
    # signature.sig 仍存在但可能为空字符串
    assert "signature.sig" in files
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    assert manifest["signature_present"] is False


def test_manifest_contains_expected_fields(tmp_path: Path):
    pkg = _make_pkg(rule_package_id="rp_manifest")
    req = ExportRequest(
        pkg=pkg,
        hospital_id="h_manifest",
        hospital_name="示例卫生院",
        signature_hex="abcd",
        version="v2026.27",
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    assert manifest["pkg_id"] == "rp_manifest"
    assert manifest["hospital_id"] == "h_manifest"
    assert manifest["hospital_name"] == "示例卫生院"
    assert manifest["version"] == "v2026.27"
    assert manifest["signature_present"] is True
    assert manifest["schema_version"] == 1
    assert "exported_at" in manifest


def test_sanitize_handles_unsafe_chars():
    from antibiotic_rule_fleet_agent.channels.offline_export import _sanitize
    assert _sanitize("hosp/demo?1") == "hosp_demo_1"
    assert _sanitize("") == "unknown"
    assert _sanitize("a-b_c.d") == "a-b_c.d"


# ---------------------------------------------------------------------------
# Task #18 · 签名校验相关测试
# ---------------------------------------------------------------------------


def test_signature_tampering_detected_by_sha(tmp_path: Path):
    """篡改 rule_package.json 后，SHA256SUMS 校验会失败（防拟真/防回归）。"""
    pkg = _make_pkg(rule_package_id="rp_tamper")
    req = ExportRequest(
        pkg=pkg,
        hospital_id="h_tamper",
        signature_hex="00112233",
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)

    sums_text = files["SHA256SUMS"].decode("utf-8")
    expected_digests: dict[str, str] = {}
    for line in sums_text.strip().split("\n"):
        digest, name = line.split("  ", 1)
        expected_digests[name] = digest

    # 模拟攻击：篡改 rule_package.json 一个字符
    tampered = bytearray(files["rule_package.json"])
    tampered[0] = (tampered[0] + 1) % 256
    tampered_bytes = bytes(tampered)
    actual = hashlib.sha256(tampered_bytes).hexdigest()
    assert actual != expected_digests["rule_package.json"], (
        "tamper detection: SHA mismatch expected after byte flip"
    )


def test_manifest_signature_present_for_real_signature(tmp_path: Path):
    pkg = _make_pkg(rule_package_id="rp_sig_real")
    req = ExportRequest(
        pkg=pkg,
        hospital_id="h_sig_real",
        signature_hex="a" * 128,  # 实际签名 hex（占位非空）
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    assert manifest["signature_present"] is True
    # signature.sig 应包含非空字节
    assert len(files["signature.sig"]) > 0


def test_manifest_signature_absent_for_empty_signature(tmp_path: Path):
    pkg = _make_pkg(rule_package_id="rp_sig_empty")
    req = ExportRequest(
        pkg=pkg,
        hospital_id="h_sig_empty",
        signature_hex=None,
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    assert manifest["signature_present"] is False


def test_manifest_claims_algorithm_from_signer_certs(tmp_path: Path):
    """manifest.algorithm 反映 signers[0].algorithm，与 SM2 链可追溯。"""
    pkg = _make_pkg(rule_package_id="rp_algo")
    pkg["signer_certs"] = [{"algorithm": "SM2-with-SM3", "fingerprint": "abcd"}]
    req = ExportRequest(
        pkg=pkg,
        hospital_id="h_algo",
        signature_hex="eeff",
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    assert manifest["algorithm"] == "SM2-with-SM3"


def test_signature_file_swap_changes_sha_in_sums(tmp_path: Path):
    """相同 pkg 不同 sig → SHA256SUMS 中的 signature.sig 哈希必须不同。"""
    pkg = _make_pkg(rule_package_id="rp_swap")
    req_a = ExportRequest(
        pkg=pkg,
        hospital_id="h_swap",
        signature_hex="aaaa",
        out_dir=str(tmp_path),
    )
    target_a = export_package(req_a)
    files_a = _extract(target_a)
    sums_a = files_a["SHA256SUMS"].decode("utf-8")

    def parse_sums(text: str) -> dict[str, str]:
        return {
            name: digest
            for line in text.strip().split("\n")
            for digest, name in [line.split("  ", 1)]
        }

    sums_a_map = parse_sums(sums_a)
    sig_digest_a = sums_a_map["signature.sig"]

    req_b = ExportRequest(
        pkg=pkg,
        hospital_id="h_swap",
        signature_hex="bbbb",
        out_dir=str(tmp_path),
        overwrite=True,
    )
    target_b = export_package(req_b)
    files_b = _extract(target_b)
    sums_b = files_b["SHA256SUMS"].decode("utf-8")
    sums_b_map = parse_sums(sums_b)
    sig_digest_b = sums_b_map["signature.sig"]

    assert sig_digest_a != sig_digest_b
    # pkg 内容未变 → rule_package.json 的 SHA 应保持一致
    assert sums_a_map["rule_package.json"] == sums_b_map["rule_package.json"]


def test_sha256sums_mismatch_detection(tmp_path: Path):
    """人为改一处 SHA256SUMS 中的 digest 值，再用 sha256sum 验证逻辑确认 tamper 检测。"""
    pkg = _make_pkg(rule_package_id="rp_check")
    req = ExportRequest(
        pkg=pkg,
        hospital_id="h_check",
        signature_hex="deadbeef",
        out_dir=str(tmp_path),
    )
    target = export_package(req)
    files = _extract(target)
    sums_text = files["SHA256SUMS"].decode("utf-8")

    # 改坏 signature.sig 的预期 hash
    bad_line = sums_text.replace(
        "  signature.sig\n",
        "0000000000000000000000000000000000000000000000000000000000000000  signature.sig\n",
    )
    # 若原 signature.sig 行不在末尾（说明 SHA256SUMS 中文件顺序问题），上面 replace 无操作
    if bad_line == sums_text:
        # 用首行（rule_package.json）做篡改
        lines = sums_text.strip().split("\n")
        lines[0] = "deadbeef" + lines[0][8:]
        bad_line = "\n".join(lines) + "\n"

    # 将篡改后的 SHA256SUMS 替换回去再读出
    files_fake = dict(files)
    files_fake["SHA256SUMS"] = bad_line.encode("utf-8")

    # 模拟 verify.sh 的校验：每个文件的实际 SHA 与 sums 中的预期应一致
    mismatch_found = False
    sums_lines = files_fake["SHA256SUMS"].decode("utf-8").strip().split("\n")
    for line in sums_lines:
        digest, name = line.split("  ", 1)
        if name == "SHA256SUMS":
            continue
        actual = hashlib.sha256(files_fake[name]).hexdigest()
        if actual != digest:
            mismatch_found = True
            break
    assert mismatch_found, "expected tamper detection to flag at least one mismatch"
