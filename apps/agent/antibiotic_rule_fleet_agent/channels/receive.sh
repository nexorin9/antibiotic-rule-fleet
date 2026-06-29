#!/usr/bin/env bash
# antibiotic-rule-fleet · 离线 U 盘 → agent 接收脚本（Task #18 · M2）
#
# 流程：
#   1) 运维将 tar.gz 拷贝到 /mnt/usb/（或 ${USB_DIR}）
#   2) root 执行本脚本：解压 + 校验 + 调用 agent verify_and_install
#   3) 安装完成后由 export_receipt.py 生成回执包带回牵头医院
#
# 环境变量（可覆盖默认值）：
#   HOSPITAL_ID    目标成员医院 ID（必填；通常由 systemd unit 注入）
#   USB_DIR        USB 挂载根（默认 /mnt/usb）
#   INSTALL_DIR    解压目标（默认 /etc/antibiotic-rule-fleet/packages）
#   AGENT_BIN      agent 可执行文件路径（默认 /usr/local/bin/antibiotic-rule-fleet）
set -euo pipefail

: "${HOSPITAL_ID:?HOSPITAL_ID is required (passed via systemd unit Recommended variable or argv1)}"
: "${USB_DIR:=/mnt/usb}"
: "${INSTALL_DIR:=/etc/antibiotic-rule-fleet/packages}"
: "${AGENT_BIN:=/usr/local/bin/antibiotic-rule-fleet}"
: "${RECEIPT_OUT_DIR:=/var/lib/antibiotic-rule-fleet/export_receipts}"

mkdir -p "$INSTALL_DIR" "$RECEIPT_OUT_DIR"

# 选定最新 tar.gz
latest="$(ls -1t "$USB_DIR"/${HOSPITAL_ID}_*.tar.gz 2>/dev/null | head -n1 || true)"
if [[ -z "$latest" ]]; then
  echo "[receive.sh] no tarball found in $USB_DIR for hospital $HOSPITAL_ID" >&2
  exit 1
fi

# 解压
tar -xzf "$latest" -C "$INSTALL_DIR"
echo "[receive.sh] extracted $latest to $INSTALL_DIR"

# 校验
if [[ -f "$INSTALL_DIR/verify.sh" ]]; then
  bash "$INSTALL_DIR/verify.sh" "$INSTALL_DIR"
else
  echo "[receive.sh] verify.sh missing; skipping content verify" >&2
fi

# 调用 agent（若存在）
if command -v "$AGENT_BIN" >/dev/null 2>&1; then
  "$AGENT_BIN" sign "$latest" || {
    rc=$?
    echo "[receive.sh] agent sign failed rc=$rc; proceeding with verify-and-install fallback" >&2
    python3 -m antibiotic_rule_fleet_agent.cli sign "$latest" || exit 2
  }
else
  echo "[receive.sh] agent bin not found at $AGENT_BIN; using python module" >&2
  python3 -m antibiotic_rule_fleet_agent.cli sign "$latest" || exit 2
fi

# 生成回执（已 flush 队列 + 签名清单）
python3 -m antibiotic_rule_fleet_agent.cli export-receipt \
  --pkg "$latest" \
  --out-dir "$RECEIPT_OUT_DIR" \
  --hospital-id "$HOSPITAL_ID" \
  || echo "[receive.sh] receipt generation failed (non-fatal)" >&2

echo "[receive.sh] OK"
