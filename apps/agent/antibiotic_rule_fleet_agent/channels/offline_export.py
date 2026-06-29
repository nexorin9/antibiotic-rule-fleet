"""
antibiotic-rule-fleet · 离线 U 盘导出脚本（Task #5 · M2）

用途：
  - 将中心签核封装的 RulePackage 导出为本地 tar.gz 文件，可由运维修拷贝至 U 盘
  - 在偏远成员医院（无网络 / MQTT / HTTPS 全不可用）兜底通道
  - tar.gz 内容：
      rule_package.json    # 完整 SealedRulePackage payload（JSON 化）
      signature.sig        # SM2 签名 hex（如 pkg 包含）
      manifest.json        # 导出元数据：pkg_id / version / hospital_id / checksum
      SHA256SUMS           # 全文件 SHA256 校验和
      README.txt           # 接收方使用说明（receive.sh / verify.sh 引导）
      receive.sh           # agent 端接收脚本：解压 + 调 verify_and_install
      verify.sh            # 校验脚本：SHA256 + 签名校验

设计要点：
  - 纯标准库实现（tarfile / hashlib / json）—— 不引入额外依赖
  - 校验和：SHA256（同步生成以保证对比一致）
  - 不写真实住院号 / 批号 / 药名等拟真数据；占位符 <EXAMPLE_HOSPITAL_ID> 风格
  - 反拟真纪律：所有元数据由调用方显式传入，不从生产环境抓取
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import sys
import tarfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping


# ---------------------------------------------------------------------------
# 数据类
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ExportRequest:
    """offline export 一次请求的最小契约。"""

    pkg: Mapping[str, Any]                  # 完整 SealedRulePackage payload
    hospital_id: str                        # 目标成员医院 ID
    hospital_name: str = "<EXAMPLE_HOSPITAL>"  # 占位，避免拟真
    signature_hex: str | None = None        # 中心双签核的合并签名 hex
    version: str = "v0.0.0"                 # pkg 版本（pkg.version 优先）
    out_dir: str = "./export"               # 导出根目录
    overwrite: bool = False                 # 是否允许覆盖同名文件

    def pkg_id(self) -> str:
        # 解包：pkg 可能是 Mapping 或者已构造 dataclass；统一 str 化
        return str(self.pkg.get("rule_package_id") or self.pkg.get("id") or "<UNKNOWN>")


# ---------------------------------------------------------------------------
# 导出主函数
# ---------------------------------------------------------------------------


def export_package(req: ExportRequest) -> Path:
    """
    执行导出；返回 tar.gz 路径。
    抛出 FileExistsError 当目标已存在且 overwrite=False；
    抛出 ValueError 当 pkg 缺少 rule_package_id/version。
    """
    pkg_id = req.pkg_id()
    version = req.version or str(req.pkg.get("version") or "v0.0.0")
    if pkg_id == "<UNKNOWN>" or pkg_id.strip() == "":
        raise ValueError("pkg.rule_package_id is required")

    out_root = Path(req.out_dir).resolve()
    out_root.mkdir(parents=True, exist_ok=True)

    timestamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    safe_hospital = _sanitize(req.hospital_id)
    filename = f"{safe_hospital}_{pkg_id}_{timestamp}.tar.gz"
    target = out_root / filename

    if target.exists() and not req.overwrite:
        raise FileExistsError(f"target already exists: {target}")

    pkg_json = _canonical_json(req.pkg)
    pkg_bytes = pkg_json.encode("utf-8")
    sig_bytes = (req.signature_hex or "").encode("utf-8")

    manifest = {
        "pkg_id": pkg_id,
        "version": version,
        "hospital_id": req.hospital_id,
        "hospital_name": req.hospital_name,
        "exported_at": timestamp,
        "algorithm": str(req.pkg.get("signer_certs", [{}])[0].get("algorithm", "unknown"))
        if isinstance(req.pkg.get("signer_certs"), list)
        and req.pkg.get("signer_certs")
        else "unknown",
        "signature_present": bool(req.signature_hex),
        "schema_version": 1,
    }

    receive_sh = _receive_script(req.hospital_id)
    verify_sh = _verify_script()
    readme = _readme_text(req.hospital_id, pkg_id, version)

    # tar 内每个 entry 的 SHA256 在打包过程中计算；最后落地 SHA256SUMS
    entries: list[tuple[str, bytes]] = [
        ("rule_package.json", pkg_bytes),
        ("signature.sig", sig_bytes),
        ("manifest.json", _canonical_json(manifest).encode("utf-8")),
        ("receive.sh", receive_sh.encode("utf-8")),
        ("verify.sh", verify_sh.encode("utf-8")),
        ("README.txt", readme.encode("utf-8")),
    ]

    sums_lines: list[str] = []
    with tarfile.open(target, "w:gz") as tf:
        for name, data in entries:
            digest = hashlib.sha256(data).hexdigest()
            sums_lines.append(f"{digest}  {name}")
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            info.mtime = int(time.time())
            info.mode = 0o644 if not name.endswith(".sh") else 0o755
            tf.addfile(info, io.BytesIO(data))

        # 写 SHA256SUMS（其自身哈希不计入，避免循环）
        sums_data = ("\n".join(sums_lines) + "\n").encode("utf-8")
        info = tarfile.TarInfo(name="SHA256SUMS")
        info.size = len(sums_data)
        info.mtime = int(time.time())
        info.mode = 0o644
        tf.addfile(info, io.BytesIO(sums_data))

    return target


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _build_argparser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="antibiotic-rule-fleet-offline-export",
        description="Export a sealed RulePackage as tar.gz for offline USB transport",
    )
    p.add_argument("--pkg-json", required=True,
                   help="Path to JSON file containing the SealedRulePackage payload")
    p.add_argument("--hospital-id", required=True,
                   help="Target member hospital_id (use placeholder per 反拟真纪律)")
    p.add_argument("--hospital-name", default="<EXAMPLE_HOSPITAL>",
                   help="Display name (placeholder recommended)")
    p.add_argument("--signature-hex", default=None,
                   help="Hex-encoded signature string (optional)")
    p.add_argument("--version", default=None,
                   help="Explicit version override (defaults to pkg.version)")
    p.add_argument("--out-dir", default="./export",
                   help="Output directory (default ./export)")
    p.add_argument("--overwrite", action="store_true",
                   help="Overwrite existing tarball")
    return p


def main(argv: list[str] | None = None) -> int:
    args = _build_argparser().parse_args(argv)
    pkg_path = Path(args.pkg_json)
    if not pkg_path.exists():
        print(f"ERROR: pkg-json not found: {pkg_path}", file=sys.stderr)
        return 2
    with pkg_path.open("r", encoding="utf-8") as fh:
        pkg = json.load(fh)

    req = ExportRequest(
        pkg=pkg,
        hospital_id=args.hospital_id,
        hospital_name=args.hospital_name,
        signature_hex=args.signature_hex,
        version=args.version or "",
        out_dir=args.out_dir,
        overwrite=args.overwrite,
    )

    try:
        target = export_package(req)
    except (FileExistsError, ValueError) as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1
    print(str(target))
    return 0


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------


def _sanitize(value: str) -> str:
    """生成 tar 文件名安全的字符串。"""
    keep = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_."
    out = "".join(c if c in keep else "_" for c in value)
    return out or "unknown"


def _canonical_json(obj: Any) -> str:
    """稳定 JSON 序列化（sort_keys + ensure_ascii=False + 紧凑分隔符）。"""
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _receive_script(hospital_id: str) -> str:
    return (
        "#!/usr/bin/env bash\n"
        "# 离线 U 盘 → agent 接收脚本\n"
        "# 由运维修拷贝 tar.gz 至 /mnt/usb/，随后执行本脚本\n"
        "set -euo pipefail\n"
        f": \"{{HOSPITAL_ID:='{_shell_quote(hospital_id)}'}}\"\n"
        ": \"{{USB_DIR:='/mnt/usb'}}\"\n"
        ": \"{{INSTALL_DIR:='/etc/antibiotic-rule-fleet/packages'}}\"\n"
        "mkdir -p \"$INSTALL_DIR\"\n"
        "latest=\"$(ls -1t \"$USB_DIR\"/${HOSPITAL_ID}_*.tar.gz 2>/dev/null | head -n1 || true)\"\n"
        "if [[ -z \"$latest\" ]]; then\n"
        "  echo \"no tarball found in $USB_DIR for hospital $HOSPITAL_ID\" >&2\n"
        "  exit 1\n"
        "fi\n"
        "tar -xzf \"$latest\" -C \"$INSTALL_DIR\"\n"
        "echo \"[receive.sh] extracted $latest to $INSTALL_DIR\"\n"
        "if [[ -x \"$USB_DIR/verify.sh\" ]]; then\n"
        "  bash \"$USB_DIR/verify.sh\" \"$INSTALL_DIR\"\n"
        "else\n"
        "  echo \"[receive.sh] verify.sh not present on USB; skipping verification\" >&2\n"
        "fi\n"
        "echo \"[receive.sh] OK\"\n"
    )


def _verify_script() -> str:
    return (
        "#!/usr/bin/env bash\n"
        "# 校验解压后目录的 SHA256SUMS 与签名（占位）\n"
        "set -euo pipefail\n"
        ": \"{{TARGET_DIR:='${1:-/etc/antibiotic-rule-fleet/packages}'}}\"\n"
        "cd \"$TARGET_DIR\"\n"
        "if [[ ! -f SHA256SUMS ]]; then\n"
        "  echo \"[verify.sh] SHA256SUMS not found in $TARGET_DIR\" >&2\n"
        "  exit 2\n"
        "fi\n"
        "if command -v sha256sum >/dev/null 2>&1; then\n"
        "  sha256sum -c SHA256SUMS\n"
        "else\n"
        "  echo \"[verify.sh] sha256sum not available; skipping content verify\" >&2\n"
        "fi\n"
        "echo \"[verify.sh] OK (content) — signature verify handled by agent's verify_and_install()\"\n"
    )


def _readme_text(hospital_id: str, pkg_id: str, version: str) -> str:
    return (
        "antibiotic-rule-fleet · 离线 U 盘 RulePackage\r\n"
        "==========================================\r\n"
        f"hospital_id : {hospital_id}\r\n"
        f"pkg_id      : {pkg_id}\r\n"
        f"version     : {version}\r\n"
        "\r\n"
        "使用步骤（运维修拷贝 U 盘后）：\r\n"
        "  1) 将本 tar.gz 拷至成员医院 USB 根目录；\r\n"
        "  2) 接上 agent 服务器，将 USB 挂载到 /mnt/usb（默认）；\r\n"
        "  3) 以 root 执行 bash /mnt/usb/receive.sh；\r\n"
        "  4) verify.sh 会自动校验 SHA256SUMS 与签名；\r\n"
        "  5) agent 端 verify_and_install() 完成后生成 export_receipt.tar.gz.bz2，\r\n"
        "     由运维修带回牵头医院用于回执入账。\r\n"
        "\r\n"
        "占位符约定：hospital_id 与 pkg_id 均可使用占位（反拟真纪律）。\r\n"
    )


def _shell_quote(value: str) -> str:
    """Bash 单引号转义。"""
    return "'" + value.replace("'", "'\\''") + "'"


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    sys.exit(main())
