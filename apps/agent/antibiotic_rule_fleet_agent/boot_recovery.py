"""antibiotic-rule-fleet · 边缘 agent 启动恢复（boot_recovery · M4）。

设计要点：
- **触发时机**：`__main__.py` 启动时先调用 `cache.sm3_self_check()` →
  若 `ok=False`，自动降级到 `boot_recovery()`；
- **恢复策略**：清空本地 SQLite 缓存 → 调用 `recovery_pull_fn`（生产
  应通过环境变量注入「拉取最新 RulePackage」的通道）→ 失败则保持空缓存
  并以 advisory 模式运行（仅本地规则拦截，无签核包）；
- **原子性**：清空动作走 `DELETE FROM rule_packages` 单事务；保留
  `rule_change_chain` 等审计表（M5 接管），本任务只处理 `rule_packages`；
- **可注入**：所有 IO / 通道调用走回调注入，便于测试 mock；
- **不抛异常**：recovery 失败仅返回 RecoveryReport{ ok=False, ... }，
  调用方根据报告决定是否退出码 0；
- **反拟真纪律**：默认 hospital_id = `<EXAMPLE_HOSPITAL_ID>`，所有日志
  / 报告字段使用占位符。
"""
from __future__ import annotations

import json
import logging
import shutil
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 数据类
# ---------------------------------------------------------------------------


@dataclass
class RecoveryReport:
    """boot_recovery 报告。"""

    triggered: bool
    reason: str
    pulled_count: int = 0
    pulled_versions: List[str] = field(default_factory=list)
    deleted_local_rows: int = 0
    errors: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    started_at: str = ""
    finished_at: str = ""

    @property
    def ok(self) -> bool:
        return bool(self.triggered) and not self.errors and not self.pulled_count == 0 and len(self.errors) == 0

    def as_dict(self) -> Dict[str, Any]:
        return {
            "triggered": self.triggered,
            "ok": self.ok,
            "reason": self.reason,
            "pulled_count": self.pulled_count,
            "pulled_versions": list(self.pulled_versions),
            "deleted_local_rows": self.deleted_local_rows,
            "errors": list(self.errors),
            "warnings": list(self.warnings),
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }


# ---------------------------------------------------------------------------
# 默认 recovery pull fn（dry-run：返回空）
# ---------------------------------------------------------------------------


def _dry_run_recovery_pull_fn(hospital_id: str) -> List[Dict[str, Any]]:
    """默认 recovery_pull_fn：dry-run，返回空列表。

    生产应由调用方注入真实通道（MQTT 订阅 / HTTPS GET / U 盘扫描等）。
    """
    logger.info(
        "[boot_recovery] dry-run pull for hospital_id=%s (no-op)",
        hospital_id,
    )
    return []


# ---------------------------------------------------------------------------
# 启动自检 → 触发恢复
# ---------------------------------------------------------------------------


RecoveryPullFn = Callable[[str], List[Dict[str, Any]]]
"""`recovery_pull_fn(hospital_id) -> List[SealedRulePackage]`。"""


class BootRecovery:
    """启动时自检 → 自动恢复协调器。

    典型用法：
        cache = RulePackageCache(hospital_id="<EXAMPLE>")
        br = BootRecovery(cache=cache, recovery_pull_fn=my_pull)
        result = br.run_on_startup()
        if not result.ok:
            logger.warning("boot recovery failed: %s", result.errors)
    """

    def __init__(
        self,
        *,
        cache: Any,
        recovery_pull_fn: Optional[RecoveryPullFn] = None,
        hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
    ) -> None:
        self.cache = cache
        self.hospital_id = hospital_id
        self.recovery_pull_fn: RecoveryPullFn = recovery_pull_fn or _dry_run_recovery_pull_fn

    # ---- 公开入口 ----
    def run_on_startup(self) -> RecoveryReport:
        """启动入口：先自检，发现失败 → 触发 recovery。"""
        started_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        report = RecoveryReport(
            triggered=False,
            reason="startup_self_check_passed",
            started_at=started_at,
        )
        try:
            check = self.cache.sm3_self_check()
        except Exception as exc:  # noqa: BLE001
            report.errors.append(f"sm3_self_check raised: {exc}")
            report.reason = "startup_self_check_raised"
            report.finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            return report
        if check.get("ok"):
            report.finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            return report
        # 自检失败 → 触发恢复
        report.triggered = True
        report.reason = (
            f"sm3_self_check_failed: rows_failed={check.get('rows_failed')} "
            f"mismatches={len(check.get('mismatches', []))}"
        )
        report.warnings.append(
            f"first mismatch: {check.get('mismatches', [{}])[0] if check.get('mismatches') else 'n/a'}"
        )
        return self._execute_recovery(report)

    # ---- 内部 ----
    def _execute_recovery(self, report: RecoveryReport) -> RecoveryReport:
        # 1) 清空本地缓存（仅 rule_packages 表）
        try:
            deleted = self._clear_cache_table()
            report.deleted_local_rows = deleted
        except Exception as exc:  # noqa: BLE001
            report.errors.append(f"clear cache table raised: {exc}")
            report.finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            return report
        # 2) 拉取最新规则包
        try:
            pkgs = self.recovery_pull_fn(self.hospital_id)
        except Exception as exc:  # noqa: BLE001
            report.errors.append(f"recovery_pull_fn raised: {exc}")
            report.finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            return report
        # 3) 安装（任一失败 → errors）
        installed = 0
        for pkg in pkgs or []:
            try:
                self.cache.verify_and_install(pkg)
                installed += 1
                report.pulled_versions.append(
                    f"{pkg.get('package_id', '?')}@{pkg.get('version', '?')}"
                )
            except Exception as exc:  # noqa: BLE001
                report.errors.append(
                    f"verify_and_install failed for "
                    f"{pkg.get('package_id', '?')}@{pkg.get('version', '?')}: {exc}"
                )
        report.pulled_count = installed
        report.finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        return report

    def _clear_cache_table(self) -> int:
        """清空 rule_packages 表（保留 schema）。"""
        conn = self.cache._conn()  # type: ignore[attr-defined]
        try:
            cur = conn.execute("DELETE FROM rule_packages")
            deleted = int(cur.rowcount or 0)
            conn.commit()
            return deleted
        finally:
            conn.close()

    # ---- 静态工具 ----
    @staticmethod
    def backup_sqlite_files(cache_path: str, backup_dir: str) -> List[str]:
        """备份当前 SQLite 文件（保留证据，便于事后审计）。"""
        written: List[str] = []
        try:
            src = Path(cache_path)
            if not src.exists():
                return written
            Path(backup_dir).mkdir(parents=True, exist_ok=True)
            ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            dst = Path(backup_dir) / f"{src.stem}.{ts}.sqlite.bak"
            shutil.copy2(str(src), str(dst))
            written.append(str(dst))
        except Exception as exc:  # noqa: BLE001
            logger.warning("backup_sqlite_files raised: %s", exc)
        return written


__all__ = [
    "BootRecovery",
    "RecoveryReport",
    "RecoveryPullFn",
]