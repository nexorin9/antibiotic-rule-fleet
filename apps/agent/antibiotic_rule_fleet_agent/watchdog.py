"""antibiotic-rule-fleet · 边缘 agent watchdog 线程（M4）。

设计要点：
- **网络恢复触发 flush**：`probe_network()` 失败累计 N 次 → 标记 offline；
  成功累计 M 次 → 标记 online + 触发 `OfflineQueue.flush(...)`；
- **SQLite 完整性巡检**：定期调用 `RulePackageCache.integrity_check()`，
  返回 `(ok=False, ...)` 时调用方应触发 `boot_recovery`（拉取最新
  RulePackage 覆盖安装；本任务暂以告警 + 计数占位）；
- **心跳占位**：每 60s 触发一次 `heartbeat_tick` 回调（Task #27 真正实现
  MQTT publish；本任务仅暴露 hook）；
- **轻量线程模型**：`Watchdog.start()` 启动后台线程，主线程可继续做其他
  工作；`stop()` 设标志位让线程在下一次循环退出（最多 1 个 cycle 延迟）；
- **可观测性**：每次循环产出 `WatchdogTick`（含 online / offline / integrity
  / flush 摘要），可被调试器 / 日志消费。
"""
from __future__ import annotations

import logging
import socket
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable, List, Optional

from .cache import RulePackageCache
from .offline_queue import OfflineQueue, SendFn

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 数据类
# ---------------------------------------------------------------------------


@dataclass
class WatchdogTick:
    """watchdog 单次循环的可观测输出。"""

    cycle: int
    ts: str
    online: bool
    integrity_ok: bool
    integrity_message: str
    queue_pending_before: int
    queue_pending_after: int
    flush_attempted: int = 0
    flush_succeeded: int = 0
    flush_failed: int = 0
    flush_dead_lettered: int = 0
    notes: List[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "cycle": self.cycle,
            "ts": self.ts,
            "online": self.online,
            "integrity_ok": self.integrity_ok,
            "integrity_message": self.integrity_message,
            "queue_pending_before": self.queue_pending_before,
            "queue_pending_after": self.queue_pending_after,
            "flush_attempted": self.flush_attempted,
            "flush_succeeded": self.flush_succeeded,
            "flush_failed": self.flush_failed,
            "flush_dead_lettered": self.flush_dead_lettered,
            "notes": list(self.notes),
        }


# ---------------------------------------------------------------------------
# 网络探活
# ---------------------------------------------------------------------------


def probe_tcp(host: str, port: int, timeout_s: float = 2.0) -> bool:
    """轻量 TCP 探活：返回 True 表示连通。失败仅返回 False，不抛。"""
    try:
        with socket.create_connection((host, int(port)), timeout=float(timeout_s)):
            return True
    except (OSError, ValueError):
        return False


# ---------------------------------------------------------------------------
# Watchdog
# ---------------------------------------------------------------------------


HeartbeatHook = Callable[["Watchdog"], None]
"""watchdog 每次循环触发的回调（Task #27 真正 publish 心跳）。"""


class Watchdog:
    """守护进程 watchdog 线程。

    典型用法：
        cache = RulePackageCache(hospital_id="<EXAMPLE>")
        queue = OfflineQueue(hospital_id="<EXAMPLE>")
        wd = Watchdog(
            cache=cache, queue=queue, send_fn=my_send_fn,
            center_host="center.local", center_port=1883,
        )
        wd.start()
        ...
        wd.stop()
    """

    def __init__(
        self,
        *,
        cache: RulePackageCache,
        queue: OfflineQueue,
        send_fn: SendFn,
        center_host: str = "127.0.0.1",
        center_port: int = 1883,
        interval_s: float = 5.0,
        network_success_threshold: int = 2,
        network_fail_threshold: int = 2,
        flush_max_batch: int = 100,
        heartbeat_hook: Optional[HeartbeatHook] = None,
    ) -> None:
        self.cache = cache
        self.queue = queue
        self.send_fn = send_fn
        self.center_host = center_host
        self.center_port = int(center_port)
        self.interval_s = max(0.1, float(interval_s))
        self.network_success_threshold = max(1, int(network_success_threshold))
        self.network_fail_threshold = max(1, int(network_fail_threshold))
        self.flush_max_batch = max(1, int(flush_max_batch))
        self.heartbeat_hook = heartbeat_hook

        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.RLock()
        self._online = False
        self._success_streak = 0
        self._fail_streak = 0
        self._cycle = 0
        self._last_tick: Optional[WatchdogTick] = None
        self._ticks: List[WatchdogTick] = []

    # ---- 状态查询 ----
    @property
    def is_online(self) -> bool:
        with self._lock:
            return self._online

    @property
    def cycle(self) -> int:
        with self._lock:
            return self._cycle

    @property
    def last_tick(self) -> Optional[WatchdogTick]:
        with self._lock:
            return self._last_tick

    def history(self, limit: int = 20) -> List[WatchdogTick]:
        with self._lock:
            return list(self._ticks[-limit:])

    # ---- 探活 ----
    def probe_network(self) -> bool:
        """对 center_host:center_port 做 TCP 探活。"""
        return probe_tcp(self.center_host, self.center_port, timeout_s=2.0)

    # ---- 单循环 ----
    def run_once(self) -> WatchdogTick:
        """执行一次 watchdog 循环（不依赖线程）。便于测试与外部调度。"""
        with self._lock:
            self._cycle += 1
            cycle = self._cycle
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        notes: List[str] = []

        # 1) 网络探活
        ok = self.probe_network()
        with self._lock:
            if ok:
                self._success_streak += 1
                self._fail_streak = 0
                promoted = (
                    not self._online
                    and self._success_streak >= self.network_success_threshold
                )
                if promoted:
                    self._online = True
            else:
                self._fail_streak += 1
                self._success_streak = 0
                demoted = (
                    self._online
                    and self._fail_streak >= self.network_fail_threshold
                )
                if demoted:
                    self._online = False
            online = self._online
        if ok and not online:
            notes.append("network probe ok but not yet promoted to online")
        if not ok and online:
            notes.append("network probe failed but not yet demoted to offline")

        # 2) SQLite 完整性
        try:
            integrity_ok, integrity_msg = self.cache.integrity_check()
        except Exception as exc:  # noqa: BLE001
            integrity_ok, integrity_msg = False, f"integrity_check raised: {exc}"

        # 3) 离线队列：online 时 flush
        pending_before = self.queue.count(status="pending")
        flush_attempted = 0
        flush_succeeded = 0
        flush_failed = 0
        flush_dead = 0
        if online and pending_before > 0:
            result = self.queue.flush(
                self.send_fn,
                max_batch=self.flush_max_batch,
            )
            flush_attempted = result.attempted
            flush_succeeded = result.succeeded
            flush_failed = result.failed
            flush_dead = result.dead_lettered
            notes.append(
                f"online flush: {result.attempted} attempt / "
                f"{result.succeeded} ok / {result.failed} retry / "
                f"{result.dead_lettered} dead ({result.duration_ms:.1f}ms)"
            )
        pending_after = self.queue.count(status="pending")

        # 4) 心跳 hook
        if self.heartbeat_hook is not None:
            try:
                self.heartbeat_hook(self)
            except Exception as exc:  # noqa: BLE001
                notes.append(f"heartbeat_hook raised: {exc}")

        tick = WatchdogTick(
            cycle=cycle,
            ts=ts,
            online=online,
            integrity_ok=integrity_ok,
            integrity_message=integrity_msg,
            queue_pending_before=pending_before,
            queue_pending_after=pending_after,
            flush_attempted=flush_attempted,
            flush_succeeded=flush_succeeded,
            flush_failed=flush_failed,
            flush_dead_lettered=flush_dead,
            notes=notes,
        )

        with self._lock:
            self._last_tick = tick
            self._ticks.append(tick)
            if len(self._ticks) > 256:
                # 仅保留最近 256 条，避免内存无界增长
                self._ticks = self._ticks[-256:]
        return tick

    # ---- 线程控制 ----
    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._loop, name="arf-watchdog", daemon=True
        )
        self._thread.start()

    def stop(self, *, join_timeout: float = 5.0) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=join_timeout)
            self._thread = None

    def _loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.run_once()
            except Exception as exc:  # noqa: BLE001
                logger.exception("watchdog cycle failed: %s", exc)
            # Event.wait 比 sleep 更响应：被 stop 立即唤醒
            if self._stop_event.wait(self.interval_s):
                break


__all__ = [
    "Watchdog",
    "WatchdogTick",
    "HeartbeatHook",
    "probe_tcp",
]
