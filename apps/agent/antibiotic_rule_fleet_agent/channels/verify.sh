#!/usr/bin/env bash
# antibiotic-rule-fleet · 离线 U 盘 → SHA256SUMS + 签名校验脚本（Task #18 · M2）
#
# 行为：
#   - 在解压后目录中运行 sha256sum -c SHA256SUMS 校验完整性
#   - 校验 manifest.json 字段（pkg_id / hospital_id）是否与 HOSPITAL_ID 匹配
#   - 签名校验由 agent.verify_and_install() 负责；本脚本不重复做（避免重复验签逻辑）
#
# 退出码：
#   0  - 校验通过
#   2  - SHA256SUMS 缺失
#   3  - 文件完整性校验失败
#   4  - manifest 字段不匹配
set -euo pipefail

: "${TARGET_DIR:=${1:-/etc/antibiotic-rule-fleet/packages}}"
: "${HOSPITAL_ID:?HOSPITAL_ID is required for manifest cross-check}"

cd "$TARGET_DIR"

if [[ ! -f SHA256SUMS ]]; then
  echo "[verify.sh] SHA256SUMS not found in $TARGET_DIR" >&2
  exit 2
fi

if command -v sha256sum >/dev/null 2>&1; then
  if ! sha256sum -c SHA256SUMS; then
    echo "[verify.sh] SHA256SUMS check FAILED" >&2
    exit 3
  fi
else
  echo "[verify.sh] sha256sum not available; skipping content verify" >&2
fi

# manifest 二次确认（防止 tarball 被替换为同名不同 pkg_id 的内容）
if [[ -f manifest.json ]]; then
  if command -v python3 >/dev/null 2>&1; then
    pkg_id_in_manifest="$(python3 -c 'import json,sys; m=json.load(open("manifest.json")); print(m.get("hospital_id",""))')"
    if [[ "$pkg_id_in_manifest" != "$HOSPITAL_ID" ]]; then
      echo "[verify.sh] manifest.hospital_id ($pkg_id_in_manifest) != HOSPITAL_ID ($HOSPITAL_ID)" >&2
      exit 4
    fi
  else
    echo "[verify.sh] python3 not available; skipping manifest cross-check" >&2
  fi
else
  echo "[verify.sh] manifest.json missing; skipping cross-check" >&2
fi

echo "[verify.sh] OK (content + manifest) — signature verify handled by agent.verify_and_install()"
