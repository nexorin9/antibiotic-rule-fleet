"""antibiotic-rule-fleet · 边缘 agent 守护进程入口（M4 · 深化 · Task #24）。

设计要点：
- **入口形态**：`python -m antibiotic_rule_fleet_agent` 启动守护进程；
  `python -m antibiotic_rule_fleet_agent --run-once` 单循环（用于测试 / cron）；
  `python -m antibiotic_rule_fleet_agent --status` 输出最近一次 tick 快照。
- **启动流程**：
    1) 创建 SQLite 缓存 + 队列
    2) 调用 `BootRecovery.run_on_startup()` 做 PRAGMA + SM3 自检
       （`ok=False` → 自动清空本地缓存 + 拉取最新 RulePackage）
    3) 自检通过 / 恢复完成 → 启动 watchdog 主循环
- **signal 处理**：SIGTERM / SIGINT → 优雅关闭（停 watchdog → flush
  offline_queue → 关闭 SQLite → 退出码 0），reentrancy 守卫防止重复触发；
- **崩溃重启**：systemd unit 配置 `Restart=always` + `RestartSec=5s`，
  本任务暴露退出码语义（exit=0 = 优雅退出；exit=1 = 启动失败），
  supervisor / systemd 据此决定是否重启；
- **可注入 send_fn**：默认 `_dry_run_send_fn` 仅打印日志 + 返回 True；
  生产应通过环境变量 / 配置文件注入 MQTT / HTTPS send_fn。
- **反拟真纪律**：默认 hospital_id 为 `<EXAMPLE_HOSPITAL_ID>` 占位。
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import signal
import sys
import threading
import time
from typing import List, Optional

from .boot_recovery import BootRecovery, RecoveryPullFn
from .cache import RulePackageCache
from .offline_queue import OfflineQueue, SendFn
from .watchdog import Watchdog

logger = logging.getLogger("antibiotic_rule_fleet_agent.daemon")


# ---------------------------------------------------------------------------
# 默认 send_fn（dry-run：仅写日志 + 返回 True）
# ---------------------------------------------------------------------------


def _dry_run_send_fn(event_type: str, payload: str) -> bool:
    """默认 send_fn：仅记录日志并返回 True（用于本地 / CI 演示）。"""
    logger.info("[dry-run] send type=%s payload_len=%d", event_type, len(payload))
    return True


def _always_fail_send_fn(event_type: str, payload: str) -> bool:
    """用于测试：始终失败。"""
    return False


def _dry_run_recovery_pull(hospital_id: str) -> list:
    """默认 recovery_pull_fn：dry-run 返回空列表。"""
    logger.info("[boot_recovery] dry-run pull for hospital_id=%s (no-op)", hospital_id)
    return []


# ---------------------------------------------------------------------------
# AgentDaemon
# ---------------------------------------------------------------------------


class AgentDaemon:
    """守护进程主控（含启动自检 + 优雅退出 · Task #24 深化）。

    线程模型：
      - 主线程：阻塞运行 watchdog（`Watchdog.start()` 后阻塞 sleep / 信号等待）；
      - watchdog 后台线程：周期性探活 + 触发 flush；
      - signal handler：SIGTERM / SIGINT → `request_stop` → watchdog.stop + flush + close。
    """

    def __init__(
        self,
        *,
        hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
        center_host: str = "127.0.0.1",
        center_port: int = 1883,
        cache_dir: str = "./data",
        queue_dir: str = "./data",
        interval_s: float = 5.0,
        send_fn: Optional[SendFn] = None,
        flush_max_batch: int = 100,
        recovery_pull_fn: Optional[RecoveryPullFn] = None,
        enable_startup_self_check: bool = True,
        capture_hook: Optional["CaptureHook"] = None,
    ) -> None:
        self.hospital_id = hospital_id
        self.center_host = center_host
        self.center_port = int(center_port)
        self.cache_dir = cache_dir
        self.queue_dir = queue_dir
        self.interval_s = float(interval_s)
        self.send_fn: SendFn = send_fn or _dry_run_send_fn
        self.flush_max_batch = int(flush_max_batch)
        self.recovery_pull_fn: RecoveryPullFn = recovery_pull_fn or _dry_run_recovery_pull
        self.enable_startup_self_check = bool(enable_startup_self_check)
        self.capture_hook = capture_hook  # 测试注入：用于停 event capture

        cache_path = _join_subdir(cache_dir, "cache", hospital_id) / f"{hospital_id}.sqlite"
        queue_path = _join_subdir(queue_dir, "queue", hospital_id) / f"{hospital_id}.sqlite"
        self.cache = RulePackageCache(hospital_id=hospital_id, db_path=cache_path)
        self.queue = OfflineQueue(hospital_id=hospital_id, db_path=queue_path)
        logger.info(
            "agent paths: cache=%s queue=%s",
            self.cache.db_path,
            self.queue.db_path,
        )
        self.watchdog = Watchdog(
            cache=self.cache,
            queue=self.queue,
            send_fn=self.send_fn,
            center_host=self.center_host,
            center_port=self.center_port,
            interval_s=self.interval_s,
            flush_max_batch=self.flush_max_batch,
        )
        self.boot_recovery = BootRecovery(
            cache=self.cache,
            recovery_pull_fn=self.recovery_pull_fn,
            hospital_id=self.hospital_id,
        )
        self._stop_event = threading.Event()
        self._shutdown_called = False
        self._last_self_check: Optional[dict] = None
        self._last_recovery: Optional[dict] = None

    # ---- 启动自检 ----
    def run_startup_self_check(self) -> dict:
        """启动时自检 → 失败时自动恢复。

        Returns 字典（含 self_check 子报告 + recovery 子报告）。
        """
        result = {"self_check": None, "recovery": None}
        if not self.enable_startup_self_check:
            result["self_check"] = {"ok": True, "skipped": True}
            return result
        # 1) SM3 自检
        try:
            self_check = self.cache.sm3_self_check()
        except Exception as exc:  # noqa: BLE001
            self_check = {"ok": False, "errors": [f"sm3_self_check raised: {exc}"]}
        result["self_check"] = self_check
        self._last_self_check = self_check
        # 2) 自检失败 → 触发 recovery
        if not self_check.get("ok"):
            logger.warning(
                "startup sm3 self-check failed (rows_failed=%s, mismatches=%s) — "
                "triggering boot_recovery",
                self_check.get("rows_failed"),
                len(self_check.get("mismatches", [])),
            )
            recovery = self.boot_recovery.run_on_startup()
            result["recovery"] = recovery.as_dict()
            self._last_recovery = result["recovery"]
            # recovery 失败：仅记录，仍以 advisory 模式启动
            if not recovery.ok:
                logger.warning(
                    "boot_recovery did not complete cleanly: errors=%s pulled=%d",
                    recovery.errors,
                    recovery.pulled_count,
                )
        else:
            logger.info(
                "startup sm3 self-check ok (rows_checked=%s rows_passed=%s)",
                self_check.get("rows_checked"),
                self_check.get("rows_passed"),
            )
        return result

    # ---- 优雅关闭（reentrancy 守卫）----
    def request_stop(self, signum: Optional[int] = None) -> None:
        if self._shutdown_called:
            logger.debug("request_stop reentry ignored (already shutting down)")
            return
        self._shutdown_called = True
        sig_name = signal.Signals(signum).name if signum else "manual"
        logger.info("shutdown requested (signal=%s) — entering graceful path", sig_name)
        # 0) 停止事件捕获（Task #10 event_capture）—— 测试用 hook
        if self.capture_hook is not None:
            try:
                self.capture_hook()
            except Exception as exc:  # noqa: BLE001
                logger.warning("capture_hook raised: %s", exc)
        # 1) 停 watchdog 循环
        self.watchdog.stop(join_timeout=3.0)
        # 2) 尝试 flush 一次（best-effort）
        try:
            flush_result = self.queue.flush(self.send_fn, max_batch=self.flush_max_batch)
            logger.info(
                "graceful flush: attempted=%d succeeded=%d failed=%d dead=%d",
                flush_result.attempted,
                flush_result.succeeded,
                flush_result.failed,
                flush_result.dead_lettered,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("graceful flush raised: %s", exc)
        # 3) 关闭 SQLite（占位：当前实现无连接池，但保留 close() 调用）
        try:
            self.cache.close()
            self.queue.close()
        except Exception as exc:  # noqa: BLE001
            logger.warning("graceful close raised: %s", exc)
        # 4) 通知主线程退出
        self._stop_event.set()

    # ---- 阻塞运行 ----
    def run_forever(self) -> int:
        """启动自检 + watchdog 后阻塞主线程直至收到信号。"""
        self.run_startup_self_check()
        self._install_signal_handlers()
        self.watchdog.start()
        logger.info(
            "agent daemon started (hospital_id=%s, center=%s:%d, interval_s=%.1f)",
            self.hospital_id,
            self.center_host,
            self.center_port,
            self.interval_s,
        )
        # 主线程阻塞：每秒检查一次 stop 标志（响应 signal）
        while not self._stop_event.is_set():
            if self._stop_event.wait(1.0):
                break
        logger.info("agent daemon exited cleanly (exit=0)")
        return 0

    def run_once(self) -> dict:
        """单循环 + 返回 tick 快照。"""
        return self.watchdog.run_once().as_dict()

    def run_startup_only(self) -> dict:
        """仅启动自检（用于 cron / 健康检查）。"""
        return self.run_startup_self_check()

    # ---- signal ----
    def _install_signal_handlers(self) -> None:
        def _handler(signum, _frame):  # noqa: ANN001
            self.request_stop(signum=signum)

        try:
            signal.signal(signal.SIGTERM, _handler)
            signal.signal(signal.SIGINT, _handler)
        except ValueError as exc:
            # 非主线程调用时 signal.signal 不可用，演示用日志
            logger.debug("signal handler not installed: %s", exc)


def _join_subdir(base: str, sub: str, hospital_id: str):
    from pathlib import Path

    return Path(base) / sub / hospital_id


# ---------------------------------------------------------------------------
# CaptureHook 类型（用于测试注入「停事件捕获」回调）
# ---------------------------------------------------------------------------


CaptureHook = Optional[callable]


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _build_argparser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python -m antibiotic_rule_fleet_agent",
        description="antibiotic-rule-fleet 边缘 agent 守护进程",
    )
    p.add_argument(
        "--hospital-id",
        default=os.environ.get("ARF_HOSPITAL_ID", "<EXAMPLE_HOSPITAL_ID>"),
        help="成员医院 ID（占位；正式环境由部署注入）",
    )
    p.add_argument(
        "--center-host",
        default=os.environ.get("ARF_CENTER_HOST", "127.0.0.1"),
        help="中心主机（用于 TCP 探活）",
    )
    p.add_argument(
        "--center-port",
        type=int,
        default=int(os.environ.get("ARF_CENTER_PORT", "1883")),
        help="中心端口（默认 1883 = MQTT）",
    )
    p.add_argument(
        "--cache-dir",
        default=os.environ.get("ARF_CACHE_DIR", "./data"),
        help="规则缓存 SQLite 父目录",
    )
    p.add_argument(
        "--queue-dir",
        default=os.environ.get("ARF_QUEUE_DIR", "./data"),
        help="离线队列 SQLite 父目录",
    )
    p.add_argument(
        "--interval-s",
        type=float,
        default=float(os.environ.get("ARF_INTERVAL_S", "5.0")),
        help="watchdog 循环间隔（秒；systemd 单元默认 60）",
    )
    p.add_argument(
        "--flush-max-batch",
        type=int,
        default=int(os.environ.get("ARF_FLUSH_MAX_BATCH", "100")),
        help="单次 flush 最大条数",
    )
    p.add_argument(
        "--send-fn-fail",
        action="store_true",
        help="注入 always-fail send_fn（用于测试 flush 失败路径）",
    )
    p.add_argument(
        "--no-startup-self-check",
        action="store_true",
        help="跳过启动自检（CI / 测试场景）",
    )
    p.add_argument(
        "--run-once",
        action="store_true",
        help="单循环后退出（用于测试 / cron）",
    )
    p.add_argument(
        "--status",
        action="store_true",
        help="输出当前缓存 / 队列 / 最近 tick 后退出",
    )
    p.add_argument(
        "--self-check",
        action="store_true",
        help="仅运行启动自检（输出 JSON 报告）后退出",
    )
    p.add_argument(
        "--log-level",
        default=os.environ.get("ARF_LOG_LEVEL", "INFO"),
        help="日志级别（DEBUG / INFO / WARNING / ERROR）",
    )
    p.add_argument("--json", action="store_true", help="以 JSON 形式输出")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = _build_argparser().parse_args(argv)
    logging.basicConfig(
        level=getattr(logging, str(args.log_level).upper(), logging.INFO),
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )

    daemon = AgentDaemon(
        hospital_id=args.hospital_id,
        center_host=args.center_host,
        center_port=args.center_port,
        cache_dir=args.cache_dir,
        queue_dir=args.queue_dir,
        interval_s=args.interval_s,
        send_fn=_always_fail_send_fn if args.send_fn_fail else None,
        flush_max_batch=args.flush_max_batch,
        enable_startup_self_check=not args.no_startup_self_check,
    )

    if args.status:
        # 输出当前状态快照后退出
        current = daemon.cache.current()
        snapshot = {
            "hospital_id": daemon.hospital_id,
            "cache_path": str(daemon.cache.db_path),
            "queue_path": str(daemon.queue.db_path),
            "cache_count": daemon.cache.count(),
            "queue_count": daemon.queue.count(),
            "queue_pending": daemon.queue.count(status="pending"),
            "queue_stats_by_type": daemon.queue.stats_by_type(),
            "current_rule": current.as_dict() if current else None,
            "last_self_check": daemon._last_self_check,
            "last_recovery": daemon._last_recovery,
        }
        if args.json:
            print(json.dumps(snapshot, ensure_ascii=False, indent=2))
        else:
            print(f"# hospital_id={snapshot['hospital_id']}")
            print(f"# cache: {snapshot['cache_path']} ({snapshot['cache_count']} rows)")
            print(f"# queue: {snapshot['queue_path']} ({snapshot['queue_count']} rows, "
                  f"pending={snapshot['queue_pending']})")
            print(f"# queue by_type: {snapshot['queue_stats_by_type']}")
            cur = snapshot["current_rule"]
            if cur:
                print(f"# current rule: {cur['package_id']} v{cur['version']} "
                      f"hash={cur['package_hash_sm3'][:16]}... installed_at={cur['installed_at']}")
            else:
                print("# current rule: <none>")
        return 0

    if args.self_check:
        # 仅启动自检（输出 JSON 报告）
        report = daemon.run_startup_only()
        if args.json:
            print(json.dumps(report, ensure_ascii=False, indent=2))
        else:
            sc = report.get("self_check", {})
            print(f"# startup sm3 self-check ok={sc.get('ok')} rows_checked="
                  f"{sc.get('rows_checked', 0)} rows_passed={sc.get('rows_passed', 0)} "
                  f"rows_failed={sc.get('rows_failed', 0)}")
            if report.get("recovery"):
                print(f"# boot_recovery triggered={report['recovery'].get('triggered')} "
                      f"ok={report['recovery'].get('ok')} pulled={report['recovery'].get('pulled_count')}")
        return 0

    if args.run_once:
        tick = daemon.run_once()
        if args.json:
            print(json.dumps(tick, ensure_ascii=False, indent=2))
        else:
            print(f"# watchdog cycle={tick['cycle']} online={tick['online']} "
                  f"integrity_ok={tick['integrity_ok']}")
            print(f"# queue: {tick['queue_pending_before']} -> {tick['queue_pending_after']} "
                  f"(attempt={tick['flush_attempted']} ok={tick['flush_succeeded']} "
                  f"failed={tick['flush_failed']} dead={tick['flush_dead_lettered']})")
            if tick["notes"]:
                for n in tick["notes"]:
                    print(f"# note: {n}")
        return 0

    # 阻塞守护模式
    return daemon.run_forever()


if __name__ == "__main__":
    sys.exit(main())