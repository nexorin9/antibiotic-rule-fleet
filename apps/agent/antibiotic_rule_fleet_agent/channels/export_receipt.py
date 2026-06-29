"""
antibiotic-rule-fleet · Task #18 · M2 离线回执打包（边缘 agent）

用途：
  - agent 在 verify_and_install 完成后，将离线队列里已 flush 的回执打包成
    tar.gz.bz2（不可篡改且小巧），由运维修带回牵头医院用于回执入账
  - 包内容：
      manifest.json              # 含 hospital_id / pkg_id / version / flush_count / signature_hex
      receipt_records.jsonl      # 每行一条回执 record (event_id / order_pseudo_id / decision / ts / channel)
      SHA256SUMS                 # 全文件 SHA256 校验和
      agent_signature.sig        # 本 agent 用 SM2 对 receipt_records.jsonl 流的签名

反拟真纪律：
  - 仅打包显式传入的回执 record，禁止抓取生产 HIS 数据
  - hospital_id / pkg_id 推荐使用占位（<EXAMPLE_HOSPITAL>）
"""

from __future__ import annotations

import argparse
import bz2
import hashlib
import io
import json
import sys
import tarfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Mapping


# ---------------------------------------------------------------------------
# 数据契约
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ReceiptRecord:
    """一条回执 record（agent 端已 flush 的事件）。"""

    event_id: str                       # 占位；如 rec_demo_0001
    order_pseudo_id: str                 # 脱敏 order_id（如 order_<EXAMPLE>）
    decision: str                        # pass / block / escalate
    ts: str                              # ISO 时间
    channel: str = "offline_usb"
    extra: Mapping[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {
            "event_id": self.event_id,
            "order_pseudo_id": self.order_pseudo_id,
            "decision": self.decision,
            "ts": self.ts,
            "channel": self.channel,
        }
        if self.extra:
            d["extra"] = dict(self.extra)
        return d


@dataclass(frozen=True)
class ExportReceiptRequest:
    pkg_id: str
    hospital_id: str
    version: str
    hospital_name: str = "<EXAMPLE_HOSPITAL>"
    records: tuple[ReceiptRecord, ...] = field(default_factory=tuple)
    agent_signature_hex: str | None = None
    out_dir: str = "./export_receipts"
    overwrite: bool = False


# ---------------------------------------------------------------------------
# 主函数
# ---------------------------------------------------------------------------


def export_receipt(req: ExportReceiptRequest) -> Path:
    if not req.pkg_id.strip():
        raise ValueError("pkg_id is required")
    if not req.hospital_id.strip():
        raise ValueError("hospital_id is required")

    out_root = Path(req.out_dir).resolve()
    out_root.mkdir(parents=True, exist_ok=True)

    timestamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    safe_hosp = _sanitize(req.hospital_id)
    safe_pid = _sanitize(req.pkg_id)
    filename = f"receipt_{safe_hosp}_{safe_pid}_{timestamp}.tar.gz.bz2"
    target = out_root / filename

    if target.exists() and not req.overwrite:
        raise FileExistsError(f"target already exists: {target}")

    manifest = {
        "pkg_id": req.pkg_id,
        "version": req.version,
        "hospital_id": req.hospital_id,
        "hospital_name": req.hospital_name,
        "flush_count": len(req.records),
        "agent_signature_present": bool(req.agent_signature_hex),
        "exported_at": timestamp,
        "schema_version": 1,
    }

    records_jsonl = ("\n".join(
        json.dumps(r.to_dict(), sort_keys=True, ensure_ascii=False) for r in req.records
    ) + ("\n" if req.records else "")).encode("utf-8")

    manifest_bytes = _canonical_json(manifest).encode("utf-8")
    sig_bytes = (req.agent_signature_hex or "").encode("utf-8")

    # 先用 sha256 计算
    file_entries: list[tuple[str, bytes]] = [
        ("manifest.json", manifest_bytes),
        ("receipt_records.jsonl", records_jsonl),
    ]
    if sig_bytes:
        file_entries.append(("agent_signature.sig", sig_bytes))

    sums_lines = []
    for name, data in file_entries:
        h = hashlib.sha256(data).hexdigest()
        sums_lines.append(f"{h}  {name}")
    sha_sums_bytes = ("\n".join(sums_lines) + "\n").encode("utf-8")
    file_entries.append(("SHA256SUMS", sha_sums_bytes))

    # 创建 tar
    tar_buf = io.BytesIO()
    with tarfile.open(fileobj=tar_buf, mode="w:gz") as tf:
        for name, data in file_entries:
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            info.mtime = int(time.time())
            info.mode = 0o644
            tf.addfile(info, io.BytesIO(data))

    # bz2 压缩
    final_bytes = bz2.compress(tar_buf.getvalue(), compresslevel=9)
    target.write_bytes(final_bytes)
    return target


def export_receipt_from_iterable(
    pkg_id: str,
    hospital_id: str,
    version: str,
    records: Iterable[ReceiptRecord] | Iterable[Mapping[str, Any]],
    **kwargs: Any,
) -> Path:
    """便捷接口：允许传入 dict-style record 或 ReceiptRecord 实例。"""
    norm: list[ReceiptRecord] = []
    for r in records:
        if isinstance(r, ReceiptRecord):
            norm.append(r)
        elif isinstance(r, Mapping):
            norm.append(
                ReceiptRecord(
                    event_id=str(r.get("event_id", "")),
                    order_pseudo_id=str(r.get("order_pseudo_id", "")),
                    decision=str(r.get("decision", "")),
                    ts=str(r.get("ts", "")),
                    channel=str(r.get("channel", "offline_usb")),
                    extra=r.get("extra", {}) or {},
                )
            )
        else:
            raise TypeError(f"unsupported record type: {type(r).__name__}")
    req = ExportReceiptRequest(
        pkg_id=pkg_id,
        hospital_id=hospital_id,
        version=version,
        records=tuple(norm),
        **kwargs,
    )
    return export_receipt(req)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _build_argparser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="antibiotic-rule-fleet-export-receipt",
        description="Package flushed offline-queue receipts into tar.gz.bz2 for centre ingest",
    )
    p.add_argument("--pkg-id", required=True)
    p.add_argument("--hospital-id", required=True)
    p.add_argument("--version", required=True)
    p.add_argument("--hospital-name", default="<EXAMPLE_HOSPITAL>")
    p.add_argument(
        "--records-jsonl",
        required=True,
        help="path to newline-delimited JSON receipt records",
    )
    p.add_argument("--agent-signature-hex", default=None)
    p.add_argument("--out-dir", default="./export_receipts")
    p.add_argument("--overwrite", action="store_true")
    return p


def main(argv: list[str] | None = None) -> int:
    args = _build_argparser().parse_args(argv)
    path = Path(args.records_jsonl)
    if not path.exists():
        print(f"ERROR: records-jsonl not found: {path}", file=sys.stderr)
        return 2

    records: list[ReceiptRecord] = []
    with path.open("r", encoding="utf-8") as fh:
        for ln in fh:
            ln = ln.strip()
            if not ln:
                continue
            obj = json.loads(ln)
            records.append(
                ReceiptRecord(
                    event_id=str(obj.get("event_id", "")),
                    order_pseudo_id=str(obj.get("order_pseudo_id", "")),
                    decision=str(obj.get("decision", "")),
                    ts=str(obj.get("ts", "")),
                    channel=str(obj.get("channel", "offline_usb")),
                    extra=obj.get("extra", {}) or {},
                )
            )

    try:
        out = export_receipt(
            ExportReceiptRequest(
                pkg_id=args.pkg_id,
                hospital_id=args.hospital_id,
                version=args.version,
                hospital_name=args.hospital_name,
                records=tuple(records),
                agent_signature_hex=args.agent_signature_hex,
                out_dir=args.out_dir,
                overwrite=args.overwrite,
            )
        )
    except (FileExistsError, ValueError) as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1
    print(str(out))
    return 0


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def _sanitize(value: str) -> str:
    safe = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_."
    return "".join(c if c in safe else "_" for c in value) or "unknown"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    sys.exit(main())
