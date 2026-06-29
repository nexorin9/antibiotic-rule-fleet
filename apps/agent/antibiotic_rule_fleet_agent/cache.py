"""antibiotic-rule-fleet · 边缘 agent 规则包缓存（M4）。

设计要点：
- **持久化**：每家成员医院一个 SQLite 文件（默认路径：
  `<data_root>/cache/<hospital_id>.sqlite`），表 `rule_packages` 单库单表；
- **验签安装**：收到中心 push 的 SealedRulePackage 后调用 `verify_and_install`：
  1) `canonicalize` 重新计算签名输入（与中心 `apps/center/src/domain/signer.ts`
     的 `buildSignInput` 完全等价：固定 key 顺序 + entries 按 ATC5 升序
     + allowed_quals 字典序），产出 `sign_input` 字符串；
  2) `sm3_hex(sign_input)` 重算包摘要，与 `pkg.package_hash_sm3` 对比；
  3) 用双签核者公钥（pubkey_pharmacy / pubkey_medical）验证 SM2 签名；
  4) 角色顺序校验：pharmacy_director 必须在 medical_director 之前；
  5) 全部通过 → 写入 SQLite（`is_current=1` 替换上一当前版本），失败抛
     `SignatureVerificationError` 不写库；
- **当前生效版本切换**：`is_current=1` 始终唯一；新版本写入触发原子
  事务：先 UPDATE 旧 is_current=0，再 INSERT 新行 is_current=1；
- **审计 hash**：每条安装记录追加 `sm3(installed_at | package_hash_sm3)`
  占位 hash，便于 M5 三链审计回查；
- **缓存损坏恢复**：`integrity_check()` 调用 `PRAGMA integrity_check`，
  失败时调用方应触发 `boot_recovery`（拉取最新 RulePackage 覆盖安装）。
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Tuple

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量与数据类
# ---------------------------------------------------------------------------


# 角色枚举（与中心端 signer.ts 的 SignerRole 严格对齐）
ROLE_PHARMACY_DIRECTOR = "pharmacy_director"
ROLE_MEDICAL_DIRECTOR = "medical_director"
EXPECTED_SIGNER_ORDER: tuple[str, ...] = (ROLE_PHARMACY_DIRECTOR, ROLE_MEDICAL_DIRECTOR)


class SignatureVerificationError(Exception):
    """规则包签名校验失败。"""

    def __init__(self, code: str, message: str, *, signer_id: Optional[str] = None) -> None:
        super().__init__(message)
        self.code = code
        self.signer_id = signer_id

    def as_dict(self) -> dict:
        return {
            "code": self.code,
            "message": str(self),
            "signer_id": self.signer_id,
        }


class CacheError(Exception):
    """SQLite 读写错误。"""


@dataclass
class InstalledRulePackage:
    """成功安装的规则包记录。"""

    id: int
    package_id: str
    version: str
    ddd_table_version: str
    package_hash_sm3: str
    state: str
    is_current: bool
    installed_at: str
    pharmacy_signer_id: str
    medical_signer_id: str
    pharmacy_fingerprint: str
    medical_fingerprint: str
    audit_hash: str
    dsl: Dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "package_id": self.package_id,
            "version": self.version,
            "ddd_table_version": self.ddd_table_version,
            "package_hash_sm3": self.package_hash_sm3,
            "state": self.state,
            "is_current": bool(self.is_current),
            "installed_at": self.installed_at,
            "pharmacy_signer_id": self.pharmacy_signer_id,
            "medical_signer_id": self.medical_signer_id,
            "pharmacy_fingerprint": self.pharmacy_fingerprint,
            "medical_fingerprint": self.medical_fingerprint,
            "audit_hash": self.audit_hash,
            "dsl": self.dsl,
        }


@dataclass
class VerificationResult:
    """签名校验过程的可观测结果。"""

    ok: bool
    errors: List[Dict[str, str]]
    details: Dict[str, Any]

    def as_dict(self) -> dict:
        return {
            "ok": self.ok,
            "errors": list(self.errors),
            "details": dict(self.details),
        }


# ---------------------------------------------------------------------------
# canonicalize / 验签
# ---------------------------------------------------------------------------


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def canonicalize(pkg: Mapping[str, Any]) -> str:
    """与中心 `signer.ts#canonicalize` 等价的稳定序列化。

    关键约束：
      - 顶层 key 顺序固定（rule_package_id, version, ddd_table_version,
        effective_at, source_template_ref, prev_version_ref, rollback_of, entries）；
      - entries 按 atc5 升序；
      - 每个 entry 的 allowed_quals 字典序；
      - JSON 无空格分隔符 `,` + `:`，与 JS `JSON.stringify` 默认行为一致。
    """
    out: Dict[str, Any] = {
        "rule_package_id": pkg.get("rule_package_id"),
        "version": pkg.get("version"),
        "ddd_table_version": pkg.get("ddd_table_version"),
        "effective_at": pkg.get("effective_at"),
        "source_template_ref": pkg.get("source_template_ref"),
        "prev_version_ref": pkg.get("prev_version_ref") or None,
        "rollback_of": pkg.get("rollback_of") or None,
        "entries": [
            {
                "atc5": e.get("atc5"),
                "generic_name": e.get("generic_name"),
                "tier": e.get("tier"),
                "allowed_quals": sorted(e.get("allowed_quals") or []),
                "notes": e.get("notes") or "",
            }
            for e in sorted(pkg.get("entries") or [], key=lambda x: x.get("atc5") or "")
        ],
    }
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))


def sm3_hex(input_str: str) -> str:
    """SM3 hex digest（GB/T 32905-2016）。"""
    from gmssl import sm3, func  # type: ignore

    return sm3.sm3_hash(func.bytes_to_list(input_str.encode("utf-8")))


def _verify_sm2(signature_hex: str, data: str, public_key_hex: str) -> bool:
    """SM2 验签（gmssl mode=1 = C1C3C2，兼容 sm-crypto JS 默认输出 r||s 格式）。

    与中心 `signer.ts#signBytes` 协议一致：sign-with-sm3 = SM3(ZA || M) 后签名
    （sm-crypto JS 的 `hash: true` 与 gmssl `sign_with_sm3` 等价）。

    gmssl 实现存在一个已知问题，本函数做了规避：
      `CryptSM2.__init__` 用 `public_key.lstrip("04")` 去除前缀；
      但 `lstrip("04")` 实际会去掉**所有**前导 0/4 字符（不仅是字面 "04"）。
      当公钥 x 坐标高位为 0/4 时，验签会因长度错误失败。
      → 我们手动去掉单次 04 前缀（不动其他字符），传 64-byte x||y 字符串。
    """
    from gmssl import sm2  # type: ignore

    if not public_key_hex or not signature_hex:
        return False
    try:
        pub_xy = public_key_hex
        if pub_xy.startswith("04"):
            pub_xy = pub_xy[2:]
        c = sm2.CryptSM2(public_key=pub_xy, private_key="", mode=1)
        return bool(c.verify_with_sm3(signature_hex, data.encode("utf-8")))
    except Exception as exc:  # noqa: BLE001
        logger.warning("sm2 verify raised: %s", exc)
        return False


def verify_signature_chain(pkg: Mapping[str, Any]) -> VerificationResult:
    """校验 SealedRulePackage 的双签核证书链。

    返回 VerificationResult；调用方可读 `result.ok` 决定是否落库。
    """
    errors: List[Dict[str, str]] = []
    certs = list(pkg.get("signer_certs") or [])
    details: Dict[str, Any] = {
        "package_hash_sm3": pkg.get("package_hash_sm3"),
        "recomputed_hash": None,
        "pharmacy_ok": False,
        "medical_ok": False,
        "signer_count": len(certs),
    }

    # 1. 数量 + 角色顺序
    if len(certs) != 2:
        errors.append({
            "code": "SIGNER_COUNT_INVALID",
            "message": f"expected 2 signer_certs, got {len(certs)}",
        })
    else:
        if certs[0].get("role") != ROLE_PHARMACY_DIRECTOR:
            errors.append({
                "code": "SIGNER_ORDER_INVALID",
                "message": "first signer must be pharmacy_director",
                "signer_id": str(certs[0].get("signer_id") or ""),
            })
        if certs[1].get("role") != ROLE_MEDICAL_DIRECTOR:
            errors.append({
                "code": "SIGNER_ORDER_INVALID",
                "message": "second signer must be medical_director",
                "signer_id": str(certs[1].get("signer_id") or ""),
            })

    # 2. 重建签名输入 + SM3 重算
    sign_input = canonicalize(pkg)
    recomputed = sm3_hex(sign_input)
    details["recomputed_hash"] = recomputed

    if recomputed != pkg.get("package_hash_sm3"):
        errors.append({
            "code": "PACKAGE_HASH_MISMATCH",
            "message": f"recomputed {recomputed} != pkg.package_hash_sm3 {pkg.get('package_hash_sm3')}",
        })

    # 3. 逐签核者验签
    pharmacy = next((c for c in certs if c.get("role") == ROLE_PHARMACY_DIRECTOR), None)
    medical = next((c for c in certs if c.get("role") == ROLE_MEDICAL_DIRECTOR), None)

    pharmacy_ok = False
    if pharmacy is not None:
        pharmacy_ok = _verify_sm2(
            pharmacy.get("signature") or "",
            sign_input,
            pharmacy.get("public_key") or "",
        )
    details["pharmacy_ok"] = pharmacy_ok
    if not pharmacy_ok and pharmacy is not None:
        errors.append({
            "code": "PHARMACY_SIG_INVALID",
            "message": "pharmacy_director signature verification failed",
            "signer_id": str(pharmacy.get("signer_id") or ""),
        })

    medical_ok = False
    if medical is not None:
        medical_ok = _verify_sm2(
            medical.get("signature") or "",
            sign_input,
            medical.get("public_key") or "",
        )
    details["medical_ok"] = medical_ok
    if not medical_ok and medical is not None:
        errors.append({
            "code": "MEDICAL_SIG_INVALID",
            "message": "medical_director signature verification failed",
            "signer_id": str(medical.get("signer_id") or ""),
        })

    return VerificationResult(
        ok=(not errors) and pharmacy_ok and medical_ok,
        errors=errors,
        details=details,
    )


# ---------------------------------------------------------------------------
# RulePackageCache：SQLite 持久化 + 验签安装
# ---------------------------------------------------------------------------


class RulePackageCache:
    """边缘 agent 端规则包缓存。

    每家成员医院一个 SQLite 文件（默认 ./data/cache/<hospital_id>.sqlite）。
    线程安全：所有写操作经由 `_lock` 串行化。
    """

    def __init__(
        self,
        hospital_id: str,
        *,
        db_path: Optional[Path] = None,
    ) -> None:
        self.hospital_id = hospital_id
        if db_path is None:
            db_path = Path(f"./data/cache/{hospital_id}.sqlite").resolve()
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    # ---- schema ----
    def _conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with self._lock:
            conn = self._conn()
            try:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS rule_packages (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        package_id TEXT NOT NULL,
                        version TEXT NOT NULL,
                        ddd_table_version TEXT NOT NULL,
                        package_hash_sm3 TEXT NOT NULL,
                        dsl_json TEXT NOT NULL,
                        state TEXT NOT NULL,
                        is_current INTEGER NOT NULL DEFAULT 0,
                        installed_at TEXT NOT NULL,
                        pharmacy_signer_id TEXT NOT NULL,
                        medical_signer_id TEXT NOT NULL,
                        pharmacy_fingerprint TEXT NOT NULL,
                        medical_fingerprint TEXT NOT NULL,
                        pharmacy_signature TEXT NOT NULL,
                        medical_signature TEXT NOT NULL,
                        pharmacy_pubkey TEXT NOT NULL,
                        medical_pubkey TEXT NOT NULL,
                        audit_hash TEXT NOT NULL,
                        UNIQUE(package_id, version)
                    )
                    """
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_rule_packages_current ON rule_packages(is_current)"
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_rule_packages_installed_at ON rule_packages(installed_at)"
                )
            finally:
                conn.close()

    # ---- 验签安装 ----
    def verify_and_install(
        self,
        pkg: Mapping[str, Any],
        *,
        actor: str = "channel",
    ) -> InstalledRulePackage:
        """校验 SealedRulePackage 并写入缓存。

        步骤：
          1) verify_signature_chain（任一 error 即抛 SignatureVerificationError）；
          2) 序列化 DSL → 写入 rule_packages；
          3) 同事务内 UPDATE 旧 is_current=0 → INSERT 新行 is_current=1。
        """
        result = verify_signature_chain(pkg)
        if not result.ok:
            first = result.errors[0] if result.errors else {"code": "UNKNOWN", "message": "unknown"}
            raise SignatureVerificationError(
                code=first.get("code", "UNKNOWN"),
                message=first.get("message", "signature verification failed"),
                signer_id=first.get("signer_id"),
            )

        certs = list(pkg.get("signer_certs") or [])
        pharmacy = next(c for c in certs if c.get("role") == ROLE_PHARMACY_DIRECTOR)
        medical = next(c for c in certs if c.get("role") == ROLE_MEDICAL_DIRECTOR)

        package_id = str(pkg.get("rule_package_id") or "")
        version = str(pkg.get("version") or "")
        if not package_id or not version:
            raise SignatureVerificationError(
                code="PKG_ID_MISSING",
                message="pkg.rule_package_id and pkg.version are required",
            )

        installed_at = _utcnow_iso()
        audit_input = f"{installed_at}|{pkg.get('package_hash_sm3') or ''}"
        audit_hash = sm3_hex(audit_input)
        dsl_json = json.dumps(dict(pkg), ensure_ascii=False, separators=(",", ":"))

        with self._lock:
            conn = self._conn()
            try:
                conn.execute("BEGIN IMMEDIATE")
                # 1) 旧当前版本置 0
                conn.execute("UPDATE rule_packages SET is_current = 0 WHERE is_current = 1")
                # 2) UPSERT 新行
                conn.execute(
                    """
                    INSERT OR REPLACE INTO rule_packages (
                        package_id, version, ddd_table_version, package_hash_sm3,
                        dsl_json, state, is_current, installed_at,
                        pharmacy_signer_id, medical_signer_id,
                        pharmacy_fingerprint, medical_fingerprint,
                        pharmacy_signature, medical_signature,
                        pharmacy_pubkey, medical_pubkey,
                        audit_hash
                    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        package_id,
                        version,
                        str(pkg.get("ddd_table_version") or ""),
                        str(pkg.get("package_hash_sm3") or ""),
                        dsl_json,
                        str(pkg.get("state") or "sealed"),
                        installed_at,
                        str(pharmacy.get("signer_id") or ""),
                        str(medical.get("signer_id") or ""),
                        str(pharmacy.get("cert_fingerprint") or ""),
                        str(medical.get("cert_fingerprint") or ""),
                        str(pharmacy.get("signature") or ""),
                        str(medical.get("signature") or ""),
                        str(pharmacy.get("public_key") or ""),
                        str(medical.get("public_key") or ""),
                        audit_hash,
                    ),
                )
                row = conn.execute(
                    "SELECT id FROM rule_packages WHERE package_id = ? AND version = ?",
                    (package_id, version),
                ).fetchone()
                conn.execute("COMMIT")
                row_id = int(row["id"]) if row else 0
            except sqlite3.Error as exc:
                conn.execute("ROLLBACK")
                raise CacheError(f"install failed: {exc}") from exc
            finally:
                conn.close()

        return InstalledRulePackage(
            id=row_id,
            package_id=package_id,
            version=version,
            ddd_table_version=str(pkg.get("ddd_table_version") or ""),
            package_hash_sm3=str(pkg.get("package_hash_sm3") or ""),
            state=str(pkg.get("state") or "sealed"),
            is_current=True,
            installed_at=installed_at,
            pharmacy_signer_id=str(pharmacy.get("signer_id") or ""),
            medical_signer_id=str(medical.get("signer_id") or ""),
            pharmacy_fingerprint=str(pharmacy.get("cert_fingerprint") or ""),
            medical_fingerprint=str(medical.get("cert_fingerprint") or ""),
            audit_hash=audit_hash,
            dsl=dict(pkg),
        )

    # ---- 查询 ----
    def current(self) -> Optional[InstalledRulePackage]:
        with self._lock:
            conn = self._conn()
            try:
                row = conn.execute(
                    "SELECT * FROM rule_packages WHERE is_current = 1 ORDER BY id DESC LIMIT 1"
                ).fetchone()
            finally:
                conn.close()
        return self._row_to_pkg(row) if row else None

    def history(self, limit: int = 50) -> List[InstalledRulePackage]:
        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute(
                    "SELECT * FROM rule_packages ORDER BY id DESC LIMIT ?",
                    (int(limit),),
                ).fetchall()
            finally:
                conn.close()
        return [self._row_to_pkg(r) for r in rows if r is not None]

    def get(self, package_id: str, version: str) -> Optional[InstalledRulePackage]:
        with self._lock:
            conn = self._conn()
            try:
                row = conn.execute(
                    "SELECT * FROM rule_packages WHERE package_id = ? AND version = ?",
                    (package_id, version),
                ).fetchone()
            finally:
                conn.close()
        return self._row_to_pkg(row) if row else None

    def count(self) -> int:
        with self._lock:
            conn = self._conn()
            try:
                row = conn.execute("SELECT COUNT(*) AS n FROM rule_packages").fetchone()
            finally:
                conn.close()
        return int(row["n"]) if row else 0

    def integrity_check(self) -> Tuple[bool, str]:
        """调用 PRAGMA integrity_check。返回 (ok, message)。"""
        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute("PRAGMA integrity_check").fetchall()
            finally:
                conn.close()
        if not rows:
            return False, "no rows from integrity_check"
        msg = str(rows[0][0]) if len(rows) == 1 else "; ".join(str(r[0]) for r in rows)
        return (msg.lower() == "ok"), msg

    def sm3_self_check(self) -> Dict[str, Any]:
        """启动时 SM3 自检：逐行重算 `audit_hash` 摘要比对。

        设计目的：检测「SQLite 文件磁盘完好但内容被外部篡改」的场景——这种情况
        `PRAGMA integrity_check` 不会报警（结构合法），但**业务字段已被改**。
        本函数对每条 `rule_packages` 行重算审计摘要并比对：
          `recomputed_audit_hash = SM3(installed_at | package_hash_sm3)`
        （与 `verify_and_install` 写入规则字节级一致）

        返回结构：
            {
              "ok": bool,                       # 全部行通过 → True
              "rows_total": int,                # 表总行数
              "rows_checked": int,              # 实际校验行数
              "rows_passed": int,               # 通过
              "rows_failed": int,               # 失败（被篡改 / 缺失字段）
              "mismatches": [                   # 失败明细（最多 10 条）
                  {
                    "package_id": str,
                    "version": str,
                    "expected_audit_hash": str,
                    "recomputed_audit_hash": str,
                    "reason": str,
                  }, ...
              ],
              "warnings": [str, ...],           # 不致命异常（如 SM3 import 失败）
              "checked_at": str,                # ISO8601 UTC
            }
        """
        report: Dict[str, Any] = {
            "ok": True,
            "rows_total": 0,
            "rows_checked": 0,
            "rows_passed": 0,
            "rows_failed": 0,
            "mismatches": [],
            "warnings": [],
            "checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        with self._lock:
            conn = self._conn()
            try:
                rows = conn.execute(
                    "SELECT package_id, version, installed_at, package_hash_sm3, "
                    "dsl_json, audit_hash FROM rule_packages"
                ).fetchall()
            finally:
                conn.close()
        report["rows_total"] = len(rows)
        report["rows_checked"] = len(rows)
        for r in rows:
            package_id = str(r["package_id"])
            version = str(r["version"])
            installed_at = str(r["installed_at"])
            stored_hash = str(r["package_hash_sm3"])
            stored_audit = str(r["audit_hash"])
            # 重算审计摘要：与 verify_and_install 写入规则一致
            try:
                recomputed_audit = sm3_hex(f"{installed_at}|{stored_hash}")
            except Exception as exc:  # noqa: BLE001
                report["rows_failed"] += 1
                report["mismatches"].append(
                    {
                        "package_id": package_id,
                        "version": version,
                        "reason": f"sm3 recompute raised: {exc}",
                    }
                )
                report["ok"] = False
                continue
            if recomputed_audit != stored_audit:
                report["rows_failed"] += 1
                if len(report["mismatches"]) < 10:
                    report["mismatches"].append(
                        {
                            "package_id": package_id,
                            "version": version,
                            "expected_audit_hash": stored_audit,
                            "recomputed_audit_hash": recomputed_audit,
                            "reason": "audit_hash mismatch (installed_at 或 "
                            "package_hash_sm3 被篡改)",
                        }
                    )
                report["ok"] = False
                continue
            report["rows_passed"] += 1
        return report

    def close(self) -> None:
        """显式关闭：当前实现无连接池占位，仅暴露 API 对称。"""
        with self._lock:
            # schema 已通过 BEGIN IMMEDIATE/COMMIT 走 WAL 同步
            pass

    # ---- 工具 ----
    @staticmethod
    def _row_to_pkg(row: sqlite3.Row) -> InstalledRulePackage:
        try:
            dsl = json.loads(row["dsl_json"]) if row["dsl_json"] else {}
        except json.JSONDecodeError:
            dsl = {}
        return InstalledRulePackage(
            id=int(row["id"]),
            package_id=str(row["package_id"]),
            version=str(row["version"]),
            ddd_table_version=str(row["ddd_table_version"]),
            package_hash_sm3=str(row["package_hash_sm3"]),
            state=str(row["state"]),
            is_current=bool(int(row["is_current"])),
            installed_at=str(row["installed_at"]),
            pharmacy_signer_id=str(row["pharmacy_signer_id"]),
            medical_signer_id=str(row["medical_signer_id"]),
            pharmacy_fingerprint=str(row["pharmacy_fingerprint"]),
            medical_fingerprint=str(row["medical_fingerprint"]),
            audit_hash=str(row["audit_hash"]),
            dsl=dsl,
        )


__all__ = [
    "RulePackageCache",
    "InstalledRulePackage",
    "VerificationResult",
    "SignatureVerificationError",
    "CacheError",
    "verify_signature_chain",
    "canonicalize",
    "sm3_hex",
    "ROLE_PHARMACY_DIRECTOR",
    "ROLE_MEDICAL_DIRECTOR",
    "EXPECTED_SIGNER_ORDER",
]
