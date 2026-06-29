"""antibiotic-rule-fleet · 边缘 agent 配置热重载（M4 · Task #27）。

设计要点：
- **订阅中心配置主题**：默认订阅 ``agent/config/<hospital_id>``，
  收到配置 payload 后立即校验 + 应用到本地状态 + 通知已注册的回调；
- **支持两类配置**：
    * ``member_hospital``  更新 ``member_hospitals.json`` 中本院元数据
      （``adapter_type`` / ``channel_priority`` / ``display_name``）；
    * ``feature_flag``     动态开关（``enable_ddd_offline_cache`` /
      ``enable_satellite_mock`` 等），写到本地 KV 供其他模块读取；
- **可注入 transport + 校验器**：transport 实现 ``subscribe(topic, on_message)``；
  validator 接受 raw payload 返回 ``(ok, parsed, error_code)``；二者均提供
  ``DryRunTransport`` / ``AllowAllValidator`` 默认实现，便于本地演示。
- **热重载快照**：每次 reload 写入 ``ConfigSyncState`` 历史（最多保留
  ``history_size`` 条），CLI ``status`` 可查看；reload 失败不抛（仅记录），
  保证守护进程主循环不退出。
- **回调契约**：回调签名 ``on_reload(cfg: ReloadedConfig) -> None``；
  回调异常被 try/except 隔离，不影响其他回调与主流程。

反拟真纪律：
  - 默认 ``hospital_id`` 为 ``<EXAMPLE_HOSPITAL_ID>`` 占位；
  - ``display_name`` 默认 ``<EXAMPLE_HOSPITAL>``，避免误传真实院名。
"""
from __future__ import annotations

import json
import logging
import os
import threading
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Deque, Dict, List, Mapping, Optional, Protocol, Tuple

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------


# 配置主题模板（与 heartbeat.HEARTBEAT_TOPIC_FMT 风格一致）
CONFIG_TOPIC_FMT = "agent/config/{hospital_id}"

# 配置类型枚举
CONFIG_TYPE_MEMBER_HOSPITAL = "member_hospital"
CONFIG_TYPE_FEATURE_FLAG = "feature_flag"
ALL_CONFIG_TYPES: tuple[str, ...] = (CONFIG_TYPE_MEMBER_HOSPITAL, CONFIG_TYPE_FEATURE_FLAG)

# 默认历史保留
DEFAULT_HISTORY_SIZE = 50

# 默认数据根
DEFAULT_DATA_ROOT = "./data"

# member_hospitals.json 子路径
MEMBER_HOSPITALS_FILENAME = "member_hospitals.json"

# feature_flags.json 子路径
FEATURE_FLAGS_FILENAME = "feature_flags.json"

# 已知 feature_flag 键白名单（防止配置漂移）
KNOWN_FEATURE_FLAGS: frozenset[str] = frozenset(
    {
        "enable_ddd_offline_cache",
        "enable_satellite_mock",
        "enable_hl7_ack_send",
        "enable_audit_chain",
        "enable_heartbeat",
    }
)


class ConfigSyncError(Exception):
    """配置同步失败。"""


# ---------------------------------------------------------------------------
# Transport 协议
# ---------------------------------------------------------------------------


class ConfigTransport(Protocol):
    """可注入的 transport 协议（生产可换 MQTT；测试用 mock）。"""

    def subscribe(self, topic: str, on_message: Callable[[str, Mapping[str, Any]], None]) -> bool:
        ...


class DryRunTransport:
    """默认 transport：仅返回 True；不真正订阅任何主题（CI / 单测使用）。

    调用方可通过 ``inject(topic, payload)`` 主动喂入配置消息以模拟中心推送。
    """

    def __init__(self) -> None:
        self.subscribed_topics: list[tuple[str, Callable[[str, Mapping[str, Any]], None]]] = []
        self.injected: list[tuple[str, dict]] = []

    def subscribe(self, topic: str, on_message: Callable[[str, Mapping[str, Any]], None]) -> bool:
        self.subscribed_topics.append((topic, on_message))
        return True

    def inject(self, topic: str, payload: Mapping[str, Any]) -> int:
        """模拟中心推送：调用所有匹配 topic 的回调；返回触发回调数。"""
        triggered = 0
        for sub_topic, cb in self.subscribed_topics:
            if sub_topic == topic:
                cb(topic, dict(payload))
                self.injected.append((topic, dict(payload)))
                triggered += 1
        return triggered


# ---------------------------------------------------------------------------
# Validator
# ---------------------------------------------------------------------------


class AllowAllValidator:
    """默认 validator：仅做最浅 schema 校验（dict + config_type 字段）。"""

    def validate(self, raw: Mapping[str, Any]) -> Tuple[bool, Optional[Dict[str, Any]], Optional[str]]:
        if not isinstance(raw, Mapping):
            return False, None, "PAYLOAD_NOT_OBJECT"
        cfg_type = raw.get("config_type")
        if cfg_type not in ALL_CONFIG_TYPES:
            return False, None, f"UNKNOWN_CONFIG_TYPE:{cfg_type!r}"
        return True, dict(raw), None


# ---------------------------------------------------------------------------
# 数据类
# ---------------------------------------------------------------------------


@dataclass
class ReloadedConfig:
    """一次成功 reload 后的标准化配置对象。"""

    config_type: str
    payload: Dict[str, Any]
    received_at: str
    applied_at: str
    source: str  # "transport" / "file_watch" / "manual"
    config_id: Optional[str] = None

    def as_dict(self) -> dict:
        return {
            "config_type": self.config_type,
            "payload": self.payload,
            "received_at": self.received_at,
            "applied_at": self.applied_at,
            "source": self.source,
            "config_id": self.config_id,
        }


@dataclass
class ConfigReloadEvent:
    """ConfigSync 内部事件流（成功 / 失败均产生一条，便于审计）。"""

    config_type: Optional[str]
    received_at: str
    success: bool
    error_code: Optional[str] = None
    error_message: Optional[str] = None
    config_id: Optional[str] = None

    def as_dict(self) -> dict:
        return {
            "config_type": self.config_type,
            "received_at": self.received_at,
            "success": self.success,
            "error_code": self.error_code,
            "error_message": self.error_message,
            "config_id": self.config_id,
        }


@dataclass
class ConfigSyncState:
    """本地配置状态（可被其他模块 import 查询）。"""

    hospital_id: str
    member_hospital: Dict[str, Any] = field(default_factory=dict)
    feature_flags: Dict[str, bool] = field(default_factory=dict)
    last_reload_at: Optional[str] = None
    last_reload_type: Optional[str] = None

    def as_dict(self) -> dict:
        return {
            "hospital_id": self.hospital_id,
            "member_hospital": dict(self.member_hospital),
            "feature_flags": dict(self.feature_flags),
            "last_reload_at": self.last_reload_at,
            "last_reload_type": self.last_reload_type,
        }


# ---------------------------------------------------------------------------
# ConfigSync
# ---------------------------------------------------------------------------


ReloadCallback = Callable[[ReloadedConfig], None]


class ConfigSync:
    """边缘 agent 配置热重载器。

    用法：
        sync = ConfigSync(hospital_id="H001", transport=DryRunTransport())
        sync.register_callback(lambda cfg: print("reloaded", cfg))
        sync.start()
        sync.transport.inject(sync.topic(), {...})  # 模拟中心推送
        sync.stop()
    """

    def __init__(
        self,
        *,
        hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
        transport: Optional[ConfigTransport] = None,
        validator: Optional[AllowAllValidator] = None,
        data_root: str = DEFAULT_DATA_ROOT,
        history_size: int = DEFAULT_HISTORY_SIZE,
        now: Optional[Callable[[], datetime]] = None,
    ) -> None:
        self.hospital_id = hospital_id
        self.transport: ConfigTransport = transport or DryRunTransport()
        self.validator = validator or AllowAllValidator()
        self.data_root = data_root
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._history_size = max(1, int(history_size))

        self._state = ConfigSyncState(hospital_id=hospital_id)
        self._callbacks: List[ReloadCallback] = []
        self._history: Deque[ConfigReloadEvent] = deque(maxlen=self._history_size)
        self._lock = threading.RLock()
        self._subscribed = False

    # ----------------------------- 主题 -----------------------------------

    def topic(self) -> str:
        return CONFIG_TOPIC_FMT.format(hospital_id=self.hospital_id)

    # ----------------------------- 注册回调 -------------------------------

    def register_callback(self, cb: ReloadCallback) -> None:
        with self._lock:
            self._callbacks.append(cb)

    def unregister_callback(self, cb: ReloadCallback) -> bool:
        with self._lock:
            try:
                self._callbacks.remove(cb)
                return True
            except ValueError:
                return False

    # ----------------------------- 启动 / 停止 ----------------------------

    def start(self) -> bool:
        """订阅配置主题；幂等（多次调用只订阅一次）。"""
        with self._lock:
            if self._subscribed:
                return True
            topic = self.topic()
            ok = False
            try:
                ok = bool(self.transport.subscribe(topic, self._on_message))
            except Exception as exc:  # noqa: BLE001
                logger.warning("transport.subscribe failed topic=%s err=%s", topic, exc)
                ok = False
            self._subscribed = ok
            return ok

    def stop(self) -> None:
        with self._lock:
            self._subscribed = False
            self._callbacks.clear()

    # ----------------------------- 消息处理 -------------------------------

    def _on_message(self, topic: str, raw_payload: Mapping[str, Any]) -> None:
        """transport 回调：校验 → 应用 → 通知回调 → 写历史。"""
        received_at = self._now().astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        ok, parsed, error_code = self.validator.validate(raw_payload)
        if not ok or parsed is None:
            event = ConfigReloadEvent(
                config_type=None,
                received_at=received_at,
                success=False,
                error_code=error_code or "VALIDATION_FAILED",
                error_message=f"validator failed: {error_code}",
            )
            with self._lock:
                self._history.append(event)
            logger.warning(
                "config reload rejected topic=%s code=%s",
                topic,
                error_code,
            )
            return

        config_type = parsed.get("config_type")
        config_id = parsed.get("config_id")
        try:
            applied = self._apply(config_type, parsed, received_at)
        except Exception as exc:  # noqa: BLE001
            event = ConfigReloadEvent(
                config_type=config_type,
                received_at=received_at,
                success=False,
                error_code="APPLY_EXCEPTION",
                error_message=str(exc),
                config_id=config_id,
            )
            with self._lock:
                self._history.append(event)
            logger.warning("config apply failed type=%s err=%s", config_type, exc)
            return

        with self._lock:
            self._state.last_reload_at = applied.applied_at
            self._state.last_reload_type = config_type
            self._history.append(
                ConfigReloadEvent(
                    config_type=config_type,
                    received_at=received_at,
                    success=True,
                    config_id=config_id,
                )
            )

        # 通知回调（try/except 隔离）
        with self._lock:
            cbs = list(self._callbacks)
        for cb in cbs:
            try:
                cb(applied)
            except Exception as exc:  # noqa: BLE001
                logger.warning("config reload callback raised err=%s", exc)

    # ----------------------------- 应用逻辑 -------------------------------

    def _apply(self, config_type: str, parsed: Mapping[str, Any], received_at: str) -> ReloadedConfig:
        if config_type == CONFIG_TYPE_MEMBER_HOSPITAL:
            return self._apply_member_hospital(parsed, received_at)
        if config_type == CONFIG_TYPE_FEATURE_FLAG:
            return self._apply_feature_flag(parsed, received_at)
        raise ConfigSyncError(f"unsupported config_type: {config_type}")

    def _apply_member_hospital(self, parsed: Mapping[str, Any], received_at: str) -> ReloadedConfig:
        body = parsed.get("payload", {})
        if not isinstance(body, Mapping):
            raise ConfigSyncError("member_hospital.payload must be object")
        # 校验必填字段
        adapter_type = body.get("adapter_type")
        channel_priority = body.get("channel_priority")
        if not isinstance(adapter_type, str) or not adapter_type:
            raise ConfigSyncError("member_hospital.adapter_type required")
        if not isinstance(channel_priority, list) or not channel_priority:
            raise ConfigSyncError("member_hospital.channel_priority must be non-empty list")

        record = {
            "hospital_id": self.hospital_id,
            "display_name": body.get("display_name", "<EXAMPLE_HOSPITAL>"),
            "adapter_type": adapter_type,
            "channel_priority": list(channel_priority),
            "updated_at": received_at,
        }
        # 内存更新
        with self._lock:
            self._state.member_hospital = record
        # 落盘
        self._persist_member_hospitals()
        return ReloadedConfig(
            config_type=CONFIG_TYPE_MEMBER_HOSPITAL,
            payload=record,
            received_at=received_at,
            applied_at=self._now().astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            source="transport",
            config_id=parsed.get("config_id"),
        )

    def _apply_feature_flag(self, parsed: Mapping[str, Any], received_at: str) -> ReloadedConfig:
        body = parsed.get("payload", {})
        if not isinstance(body, Mapping):
            raise ConfigSyncError("feature_flag.payload must be object")
        flags: Dict[str, bool] = {}
        unknown: list[str] = []
        for k, v in body.items():
            if k not in KNOWN_FEATURE_FLAGS:
                unknown.append(k)
                continue
            if not isinstance(v, bool):
                raise ConfigSyncError(f"feature_flag[{k}] must be bool")
            flags[k] = v
        # 未知键写入日志但不影响 apply（中心可能前向兼容）
        if unknown:
            logger.info("feature_flag ignored unknown keys=%s", unknown)
        with self._lock:
            self._state.feature_flags.update(flags)
        # 落盘
        self._persist_feature_flags()
        return ReloadedConfig(
            config_type=CONFIG_TYPE_FEATURE_FLAG,
            payload={"flags": flags, "ignored": unknown},
            received_at=received_at,
            applied_at=self._now().astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            source="transport",
            config_id=parsed.get("config_id"),
        )

    # ----------------------------- 持久化 ---------------------------------

    def _persist_member_hospitals(self) -> None:
        try:
            base = Path(self.data_root) / "config" / self.hospital_id
            base.mkdir(parents=True, exist_ok=True)
            target = base / MEMBER_HOSPITALS_FILENAME
            with self._lock:
                obj = self._state.member_hospital or {}
            target.write_text(
                json.dumps(obj, ensure_ascii=False, indent=2),
                encoding="utf8",
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("member_hospitals persist failed err=%s", exc)

    def _persist_feature_flags(self) -> None:
        try:
            base = Path(self.data_root) / "config" / self.hospital_id
            base.mkdir(parents=True, exist_ok=True)
            target = base / FEATURE_FLAGS_FILENAME
            with self._lock:
                obj = dict(self._state.feature_flags)
            target.write_text(
                json.dumps(obj, ensure_ascii=False, indent=2),
                encoding="utf8",
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("feature_flags persist failed err=%s", exc)

    # ----------------------------- 快照 -----------------------------------

    def state(self) -> ConfigSyncState:
        with self._lock:
            return ConfigSyncState(
                hospital_id=self._state.hospital_id,
                member_hospital=dict(self._state.member_hospital),
                feature_flags=dict(self._state.feature_flags),
                last_reload_at=self._state.last_reload_at,
                last_reload_type=self._state.last_reload_type,
            )

    def history(self, limit: Optional[int] = None) -> List[ConfigReloadEvent]:
        with self._lock:
            items = list(self._history)
        if limit is not None and limit >= 0:
            return items[-int(limit):]
        return items

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "hospital_id": self.hospital_id,
                "topic": self.topic(),
                "subscribed": self._subscribed,
                "state": self.state().as_dict(),
                "history_size": len(self._history),
            }


# ---------------------------------------------------------------------------
# CLI 入口
# ---------------------------------------------------------------------------


def _main(argv: Optional[list] = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(
        prog="antibiotic_rule_fleet_agent.config_sync",
        description="边缘 agent 配置热重载器（dry-run 模式）",
    )
    parser.add_argument("--hospital-id", default=os.environ.get("ARF_HOSPITAL_ID", "<EXAMPLE_HOSPITAL_ID>"))
    parser.add_argument("--data-root", default=os.environ.get("ARF_DATA_ROOT", DEFAULT_DATA_ROOT))
    parser.add_argument("--status", action="store_true", help="打印当前快照后退出")
    parser.add_argument("--inject", help="注入一段配置 JSON（仅 status 模式有效）")
    args = parser.parse_args(argv)

    sync = ConfigSync(hospital_id=args.hospital_id, data_root=args.data_root)
    if args.status:
        if args.inject:
            payload = json.loads(args.inject)
            sync.start()
            topic = sync.topic()
            assert isinstance(sync.transport, DryRunTransport)
            sync.transport.inject(topic, payload)
        print(json.dumps(sync.snapshot(), ensure_ascii=False, indent=2))
        return 0

    # 非 status：演示订阅 → 等待
    sync.start()
    print(json.dumps({"subscribed_topic": sync.topic()}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(_main())
