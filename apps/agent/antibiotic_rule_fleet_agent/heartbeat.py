"""antibiotic-rule-fleet · 边缘 agent 心跳发布器（M4 · Task #27）。

设计要点：
- **周期性发布**：默认每 60s 通过 ``MQTT publish`` 向中心 ``agent/heartbeat/<hospital_id>``
  主题推送一条心跳消息；可通过 ``interval_s`` / ``run_once`` 注入便于测试。
- **可注入 publisher**：不直接依赖 paho-mqtt；通过 ``HeartbeatPublisher`` 协议注入
  （``publish(topic, payload) -> bool``），MQTT 实现 / dry-run / 测试替身均可。
- **payload 字段**（与中心端 ``agent-registry.ts`` 字段严格对齐）：
    * ``agent_id``                设备唯一 ID（持久化在 agent 缓存中，默认 ``<EXAMPLE_AGENT_ID>``）
    * ``hospital_id``             成员医院 ID
    * ``ts``                      心跳时间（ISO 8601 UTC）
    * ``rule_version``            当前生效 RulePackage 版本（含 "v2026.27" / "<NO_PKG>" 占位）
    * ``queue_len``               离线队列 pending 数量
    * ``last_event_at``           最近一次拦截事件时间（ISO 8601 / null）
    * ``free_disk_mb``            数据目录可用空间（MB，-1 表示不可用）
- **节流 + 状态机**：内置 ``idle / publishing / stopped`` 三态；``stop()`` 后调用方
  仍可查询 ``last_heartbeat`` 快照；运行中异常仅记录 warning，不退出线程，便于
  watchdog 下一轮重试。
- **SM3 指纹占位**：每条 payload 计算 ``sm3(canonical_json(payload))`` 写入
  ``payload_hash``，便于中心端在弱信任网络上做幂等去重；不强制使用真 SM3 库
  （dev 环境 fallback hashlib.sha256 → 标注 ``alg=sha256``）。

反拟真纪律：
  - 默认 ``hospital_id`` / ``agent_id`` 为 ``<EXAMPLE_HOSPITAL_ID>`` / ``<EXAMPLE_AGENT_ID>``
  - ``free_disk_mb`` 探测路径为 ``<data_root>``（默认 ``./data``），避开生产路径
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import shutil
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Mapping, Optional, Protocol

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------


# 心跳主题模板（中心端 subscribe 时按 hospital_id 维度通配）
HEARTBEAT_TOPIC_FMT = "agent/heartbeat/{hospital_id}"

# 配置主题（中心→agent 配置热重载）
CONFIG_TOPIC_FMT = "agent/config/{hospital_id}"

# 默认心跳周期（秒）
DEFAULT_INTERVAL_S = 60.0

# 默认 disk 探测路径
DEFAULT_DATA_ROOT = "./data"

# agent_id 持久化文件名
AGENT_ID_FILENAME = "agent_id.json"


class HeartbeatError(Exception):
    """心跳发布失败。"""


# ---------------------------------------------------------------------------
# Publisher 协议
# ---------------------------------------------------------------------------


class HeartbeatPublisher(Protocol):
    """可注入的 publisher 接口（生产可换 paho-mqtt；测试用 mock）。"""

    def publish(self, topic: str, payload: Mapping[str, Any]) -> bool:
        ...


class DryRunPublisher:
    """默认 publisher：仅写日志 + 缓存到内存列表，便于本地 / CI 演示。"""

    def __init__(self) -> None:
        self.published: list[tuple[str, dict]] = []

    def publish(self, topic: str, payload: Mapping[str, Any]) -> bool:
        self.published.append((topic, dict(payload)))
        logger.info(
            "[dry-run] heartbeat published topic=%s payload_keys=%s",
            topic,
            sorted(payload.keys()),
        )
        return True


# ---------------------------------------------------------------------------
# 数据类
# ---------------------------------------------------------------------------


@dataclass
class HeartbeatPayload:
    """心跳 payload（序列化后与中心 agent-registry.ts 字段对齐）。"""

    agent_id: str
    hospital_id: str
    ts: str
    rule_version: str
    queue_len: int
    last_event_at: Optional[str]
    free_disk_mb: int
    payload_hash: str = ""
    hash_alg: str = "sha256"

    def as_dict(self) -> dict:
        return {
            "agent_id": self.agent_id,
            "hospital_id": self.hospital_id,
            "ts": self.ts,
            "rule_version": self.rule_version,
            "queue_len": int(self.queue_len),
            "last_event_at": self.last_event_at,
            "free_disk_mb": int(self.free_disk_mb),
            "payload_hash": self.payload_hash,
            "hash_alg": self.hash_alg,
        }


@dataclass
class HeartbeatTick:
    """心跳发布循环单次可观测输出（与 watchdog.WatchdogTick 风格一致）。"""

    cycle: int
    published: bool
    payload: HeartbeatPayload
    error_code: Optional[str] = None
    error_message: Optional[str] = None
    notes: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "cycle": self.cycle,
            "published": self.published,
            "payload": self.payload.as_dict(),
            "error_code": self.error_code,
            "error_message": self.error_message,
            "notes": list(self.notes),
        }


# ---------------------------------------------------------------------------
# 资源采集器（可注入）
# ---------------------------------------------------------------------------


def _default_free_disk_mb(path: str) -> int:
    """探测 ``path`` 所在磁盘可用空间（MB）；失败返回 -1。"""
    try:
        usage = shutil.disk_usage(path)
        return int(usage.free // (1024 * 1024))
    except Exception as exc:  # noqa: BLE001
        logger.warning("free_disk_mb probe failed path=%s err=%s", path, exc)
        return -1


def _default_load_agent_id(data_root: str) -> str:
    """从 ``<data_root>/agent_id.json`` 读取持久化 agent_id；不存在则生成占位。"""
    base = Path(data_root)
    target = base / AGENT_ID_FILENAME
    if target.exists():
        try:
            obj = json.loads(target.read_text(encoding="utf-8"))
            if isinstance(obj, dict) and isinstance(obj.get("agent_id"), str):
                return obj["agent_id"]
        except Exception as exc:  # noqa: BLE001
            logger.warning("agent_id.json read failed err=%s, regenerating", exc)
    # 占位 agent_id（不写真实设备指纹 / 真实 IP）
    placeholder = "<EXAMPLE_AGENT_ID>"
    try:
        base.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps({"agent_id": placeholder, "ts": _now_iso()}, ensure_ascii=False),
            encoding="utf8",
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("agent_id.json write failed err=%s", exc)
    return placeholder


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _canonical_json(payload: Mapping[str, Any]) -> str:
    """稳定 JSON 序列化（sort_keys + ensure_ascii=False）。"""
    return json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _sm3_like_hash(text: str, alg: str = "sha256") -> str:
    """dev 环境的 SM3 占位：默认 SHA256；未来可替换 gmssl.sm3。

    中心端仅做幂等去重（不依赖算法本身的安全性），故占位可用。
    """
    h = hashlib.new(alg)
    h.update(text.encode("utf-8"))
    return f"{alg}:{h.hexdigest()}"


# ---------------------------------------------------------------------------
# HeartbeatLoop
# ---------------------------------------------------------------------------


class HeartbeatLoop:
    """周期性心跳发布器（start/stop 接口 + run_once 同步入口）。

    用法：
        loop = HeartbeatLoop(agent_id=..., hospital_id=..., publisher=DryRunPublisher())
        loop.start()           # 启动后台线程
        ...
        loop.stop()            # 优雅停止

    或者：
        tick = loop.run_once() # 同步执行一次（集成测试 / 一次性场景）
    """

    def __init__(
        self,
        *,
        agent_id: str = "<EXAMPLE_AGENT_ID>",
        hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
        publisher: Optional[HeartbeatPublisher] = None,
        rule_version_fn: Optional[Callable[[], str]] = None,
        queue_len_fn: Optional[Callable[[], int]] = None,
        last_event_at_fn: Optional[Callable[[], Optional[str]]] = None,
        free_disk_mb_fn: Optional[Callable[[], int]] = None,
        interval_s: float = DEFAULT_INTERVAL_S,
        data_root: str = DEFAULT_DATA_ROOT,
        now: Optional[Callable[[], datetime]] = None,
    ) -> None:
        self.agent_id = agent_id or _default_load_agent_id(data_root)
        self.hospital_id = hospital_id
        self.publisher: HeartbeatPublisher = publisher or DryRunPublisher()
        self.rule_version_fn = rule_version_fn
        self.queue_len_fn = queue_len_fn
        self.last_event_at_fn = last_event_at_fn
        self.free_disk_mb_fn = free_disk_mb_fn or (lambda: _default_free_disk_mb(data_root))
        self.interval_s = float(interval_s)
        self.data_root = data_root
        self._now = now or (lambda: datetime.now(timezone.utc))

        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._cycle = 0
        self._last_tick: Optional[HeartbeatTick] = None
        self._last_payload: Optional[HeartbeatPayload] = None
        self._lock = threading.Lock()
        self._dr = None  # dry-run publisher reference for测试

    # ----------------------------- 构造 payload ----------------------------

    def build_payload(self) -> HeartbeatPayload:
        """采集资源 → 构造 payload（单次可独立调用，便于单测）。"""
        rule_version = "<NO_PKG>"
        if self.rule_version_fn is not None:
            try:
                rule_version = str(self.rule_version_fn() or "<NO_PKG>")
            except Exception as exc:  # noqa: BLE001
                logger.warning("rule_version_fn failed err=%s", exc)

        queue_len = 0
        if self.queue_len_fn is not None:
            try:
                v = int(self.queue_len_fn())
                queue_len = max(0, v)
            except Exception as exc:  # noqa: BLE001
                logger.warning("queue_len_fn failed err=%s", exc)

        last_event_at: Optional[str] = None
        if self.last_event_at_fn is not None:
            try:
                last_event_at = self.last_event_at_fn()
                if last_event_at is not None and not isinstance(last_event_at, str):
                    last_event_at = str(last_event_at)
            except Exception as exc:  # noqa: BLE001
                logger.warning("last_event_at_fn failed err=%s", exc)

        try:
            free_disk_mb = int(self.free_disk_mb_fn())
        except Exception as exc:  # noqa: BLE001
            logger.warning("free_disk_mb_fn failed err=%s", exc)
            free_disk_mb = -1

        ts = self._now().astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        # 先不带 hash 构造，再回填 hash（保证 canonical 顺序稳定）
        draft = HeartbeatPayload(
            agent_id=self.agent_id,
            hospital_id=self.hospital_id,
            ts=ts,
            rule_version=rule_version,
            queue_len=queue_len,
            last_event_at=last_event_at,
            free_disk_mb=free_disk_mb,
        )
        canonical = _canonical_json(draft.as_dict())
        draft.payload_hash = _sm3_like_hash(canonical, "sha256")
        return draft

    # ----------------------------- 同步执行 -------------------------------

    def run_once(self) -> HeartbeatTick:
        """同步发布一次心跳（测试 / cron / 一次性场景）。"""
        with self._lock:
            self._cycle += 1
            cycle = self._cycle
        payload = self.build_payload()
        topic = HEARTBEAT_TOPIC_FMT.format(hospital_id=self.hospital_id)
        published = False
        error_code: Optional[str] = None
        error_message: Optional[str] = None
        try:
            published = bool(self.publisher.publish(topic, payload.as_dict()))
        except Exception as exc:  # noqa: BLE001
            error_code = "PUBLISH_EXCEPTION"
            error_message = str(exc)
            logger.warning(
                "heartbeat publish exception hospital_id=%s err=%s",
                self.hospital_id,
                exc,
            )
        if not published and error_code is None:
            error_code = "PUBLISH_FAILED"
            error_message = "publisher returned False"

        tick = HeartbeatTick(
            cycle=cycle,
            published=published,
            payload=payload,
            error_code=error_code,
            error_message=error_message,
        )
        with self._lock:
            self._last_tick = tick
            self._last_payload = payload
        return tick

    # ----------------------------- 异步循环 -------------------------------

    def start(self) -> None:
        """启动后台线程（仅启动一次；多次调用只记录 warning）。"""
        if self._thread and self._thread.is_alive():
            logger.warning("HeartbeatLoop.start() called while running (ignored)")
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._loop_main, name=f"heartbeat-{self.hospital_id}", daemon=True
        )
        self._thread.start()

    def stop(self, *, timeout_s: float = 5.0) -> None:
        """请求后台线程退出（最多等待 timeout_s 秒）。"""
        self._stop_event.set()
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=float(timeout_s))
        self._thread = None

    def _loop_main(self) -> None:
        """后台循环：每次 sleep 周期 → run_once()；遇 stop_event 退出。"""
        # 首轮立即发心跳（便于冷启动后中心快速注册）
        try:
            self.run_once()
        except Exception as exc:  # noqa: BLE001
            logger.warning("initial heartbeat failed err=%s", exc)
        while not self._stop_event.is_set():
            # 用 Event.wait 支持 stop 即时唤醒
            if self._stop_event.wait(self.interval_s):
                break
            try:
                self.run_once()
            except Exception as exc:  # noqa: BLE001
                logger.warning("heartbeat loop iteration failed err=%s", exc)

    # ----------------------------- 快照 -----------------------------------

    def last_tick(self) -> Optional[HeartbeatTick]:
        with self._lock:
            return self._last_tick

    def last_payload(self) -> Optional[HeartbeatPayload]:
        with self._lock:
            return self._last_payload

    def snapshot(self) -> Dict[str, Any]:
        """给中心 / dashboard / 集成测试用的不可变快照。"""
        with self._lock:
            return {
                "agent_id": self.agent_id,
                "hospital_id": self.hospital_id,
                "interval_s": self.interval_s,
                "running": bool(self._thread and self._thread.is_alive()),
                "cycle": self._cycle,
                "last_tick": self._last_tick.as_dict() if self._last_tick else None,
            }


# ---------------------------------------------------------------------------
# CLI 入口（python -m antibiotic_rule_fleet_agent.heartbeat --once）
# ---------------------------------------------------------------------------


def _main(argv: Optional[list] = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(
        prog="antibiotic_rule_fleet_agent.heartbeat",
        description="边缘 agent 心跳发布器（dry-run 模式）",
    )
    parser.add_argument("--hospital-id", default=os.environ.get("ARF_HOSPITAL_ID", "<EXAMPLE_HOSPITAL_ID>"))
    parser.add_argument("--agent-id", default=os.environ.get("ARF_AGENT_ID") or _default_load_agent_id(DEFAULT_DATA_ROOT))
    parser.add_argument("--interval-s", type=float, default=DEFAULT_INTERVAL_S)
    parser.add_argument("--data-root", default=os.environ.get("ARF_DATA_ROOT", DEFAULT_DATA_ROOT))
    parser.add_argument("--rule-version", default="<NO_PKG>", help="占位 rule_version（默认 <NO_PKG>）")
    parser.add_argument("--queue-len", type=int, default=0)
    parser.add_argument("--last-event-at", default=None)
    parser.add_argument("--once", action="store_true", help="只跑一次并退出")
    args = parser.parse_args(argv)

    loop = HeartbeatLoop(
        agent_id=args.agent_id,
        hospital_id=args.hospital_id,
        rule_version_fn=lambda: args.rule_version,
        queue_len_fn=lambda: int(args.queue_len),
        last_event_at_fn=lambda: args.last_event_at,
        interval_s=args.interval_s,
        data_root=args.data_root,
    )
    if args.once:
        tick = loop.run_once()
        print(json.dumps(tick.as_dict(), ensure_ascii=False, indent=2))
        return 0 if tick.published else 1

    loop.start()
    try:
        while True:
            time.sleep(args.interval_s)
    except KeyboardInterrupt:
        loop.stop()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(_main())
