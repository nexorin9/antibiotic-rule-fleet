"""
antibiotic-rule-fleet · Task #18 · 离线回执打包测试（pytest）

覆盖：
  - export_receipt() 创建 tar.gz.bz2 含 manifest + records jsonl + SHA256SUMS
  - 必要字段缺失抛 ValueError
  - 同名 + overwrite=False 抛 FileExistsError
  - SHA256SUMS 校验和与实际一致
  - 无 records 时仍可打包（flush_count=0）
"""

from __future__ import annotations

import bz2
import hashlib
import io
import json
import sys
import tarfile
from datetime import datetime, timezone
from pathlib import Path

import pytest

# 让 antibiotic_rule_fleet_agent 可被 import
ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from antibiotic_rule_fleet_agent.channels.export_receipt import (  # noqa: E402
    ExportReceiptRequest,
    ReceiptRecord,
    export_receipt,
)


def _ts() -> str:
    return datetime(2026, 6, 29, 20, 0, 0, tzinfo=timezone.utc).isoformat()


def _records() -> tuple[ReceiptRecord, ...]:
    return (
        ReceiptRecord(
            event_id="rec_demo_0001",
            order_pseudo_id="order_<EXAMPLE>",
            decision="block",
            ts=_ts(),
            channel="offline_usb",
        ),
        ReceiptRecord(
            event_id="rec_demo_0002",
            order_pseudo_id="order_<EXAMPLE>",
            decision="pass",
            ts=_ts(),
        ),
    )


def _read_targz_bz2(path: Path) -> dict[str, bytes]:
    raw = path.read_bytes()
    decompressed = bz2.decompress(raw)
    out: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(decompressed), mode="r:gz") as tf:
        for member in tf.getmembers():
            if member.isfile():
                fh = tf.extractfile(member)
                if fh is not None:
                    out[member.name] = fh.read()
    return out


def test_export_receipt_happy_path(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_demo_001",
        hospital_id="hosp_demo_001",
        version="v2026.27",
        hospital_name="示例县医院",
        records=_records(),
        agent_signature_hex="a1b2c3d4e5",
        out_dir=str(tmp_path),
    )
    target = export_receipt(req)
    assert target.exists()
    assert target.suffix == ".bz2" or target.name.endswith(".tar.gz.bz2")
    assert target.stat().st_size > 0

    files = _read_targz_bz2(target)
    expected = {"manifest.json", "receipt_records.jsonl", "agent_signature.sig", "SHA256SUMS"}
    assert expected.issubset(files.keys())


def test_export_receipt_records_jsonl_well_formed(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_demo_002",
        hospital_id="hosp_demo_002",
        version="v2026.27",
        records=_records(),
        out_dir=str(tmp_path),
    )
    target = export_receipt(req)
    files = _read_targz_bz2(target)

    lines = files["receipt_records.jsonl"].decode("utf-8").strip().split("\n")
    assert len(lines) == 2
    parsed = [json.loads(line) for line in lines]
    assert parsed[0]["decision"] == "block"
    assert parsed[1]["decision"] == "pass"


def test_export_receipt_sha256sums_matches_actual(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_demo_003",
        hospital_id="hosp_demo_003",
        version="v2026.27",
        records=_records(),
        out_dir=str(tmp_path),
    )
    target = export_receipt(req)
    files = _read_targz_bz2(target)

    sums_text = files["SHA256SUMS"].decode("utf-8")
    expected_map: dict[str, str] = {}
    for line in sums_text.strip().split("\n"):
        digest, name = line.split("  ", 1)
        expected_map[name] = digest

    for name, data in files.items():
        if name == "SHA256SUMS":
            continue
        actual = hashlib.sha256(data).hexdigest()
        assert actual == expected_map[name], f"mismatch for {name}"


def test_export_receipt_missing_pkg_id_raises(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="",
        hospital_id="h",
        version="v",
        records=_records(),
        out_dir=str(tmp_path),
    )
    with pytest.raises(ValueError):
        export_receipt(req)


def test_export_receipt_missing_hospital_id_raises(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_demo",
        hospital_id="   ",
        version="v",
        records=_records(),
        out_dir=str(tmp_path),
    )
    with pytest.raises(ValueError):
        export_receipt(req)


def test_export_receipt_existing_file_without_overwrite_raises(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_dup",
        hospital_id="h_dup",
        version="v",
        records=_records(),
        out_dir=str(tmp_path),
    )
    export_receipt(req)
    with pytest.raises(FileExistsError):
        export_receipt(req)


def test_export_receipt_overwrite_replaces(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_ow",
        hospital_id="h_ow",
        version="v",
        records=_records(),
        out_dir=str(tmp_path),
    )
    t1 = export_receipt(req)
    size1 = t1.stat().st_size
    req2 = ExportReceiptRequest(
        pkg_id="rp_ow",
        hospital_id="h_ow",
        version="v",
        records=_records(),
        out_dir=str(tmp_path),
        overwrite=True,
    )
    t2 = export_receipt(req2)
    assert t2.exists()
    # same content (records identical) → same compressed size
    assert t2.stat().st_size == size1


def test_export_receipt_no_records_still_works(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_empty",
        hospital_id="h_empty",
        version="v",
        records=tuple(),
        out_dir=str(tmp_path),
    )
    target = export_receipt(req)
    files = _read_targz_bz2(target)
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    assert manifest["flush_count"] == 0
    # receipt_records.jsonl 仍然存在但为空
    content = files["receipt_records.jsonl"].decode("utf-8")
    assert content == ""


def test_export_receipt_no_signature_excludes_sig_file(tmp_path: Path):
    req = ExportReceiptRequest(
        pkg_id="rp_nosig",
        hospital_id="h_nosig",
        version="v",
        records=_records(),
        agent_signature_hex=None,
        out_dir=str(tmp_path),
    )
    target = export_receipt(req)
    files = _read_targz_bz2(target)
    # signature 文件不存在时不应打包占位文件，避免污染 SHA256SUMS
    assert "agent_signature.sig" not in files
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    assert manifest["agent_signature_present"] is False
