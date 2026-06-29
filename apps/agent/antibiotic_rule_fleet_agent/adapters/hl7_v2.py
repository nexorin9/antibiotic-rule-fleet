"""HL7 v2 Adapter。

解析 HL7 v2 ORM/ORU 消息（MSH/PID/PV1/ORC/RXE 段），提取：
    order_id            <- ORC-2 (Placer Order Number) / ORC-3 (Filler Order Number)
    patient_pseudo_id   <- PID-3 (Patient Identifier List)
    atc_code            <- RXE-2 (Give Code / ATC5 占位)
    prescriber_qual     <- ORC-12 (Ordering Provider) 或 RXE-13（处方医师资质）
    order_ts            <- ORC-9 (Date/Time of Transaction) / ORC-15

设计要点：
- 默认使用 hl7apy 严格解析；解析失败抛 AdapterParseError 带 segment 定位；
- fetch_orders_since 接受 MLLP / 文件 / 内存三种来源（`source="mllp"|"file"|"memory"`）；
- 字段映射可通过 `field_map` 注入或从 YAML 加载（field_map.yaml）；
  未注入时使用默认 ORC/RXE/PID 段；
- fallback_field_map：主字段缺失时按备选段顺次尝试；
- push_alert 走 MLLP 回 AA/AE ACK（best-effort，失败返回 False 不抛）；
- send_ack: 独立构建 HL7 MSA 段（AA/AE/AR）回包，便于上层显式 ACK；
- fetch_with_retry: 3 次指数退避；AdapterFetchError 重试，AdapterParseError 不重试直接入 DLQ。
"""
from __future__ import annotations

import logging
import os
import socket
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence

from .base import (
    HISAdapter,
    OrderEvent,
    OrderEventBatch,
    AdapterHealth,
    AlertPayload,
    PRESCRIBER_QUAL_CODES,
)
from .errors import AdapterConfigError, AdapterFetchError, AdapterParseError

logger = logging.getLogger(__name__)

# DLQ 失败回调签名：(raw_payload: str, exc: BaseException) -> None
OnFailureCallback = Callable[[str, BaseException], None]


# HL7 v2 MLLP 帧定界符：VT (0x0B) ... FS (0x1C) + CR (0x0D)
MLLP_START = b"\x0b"
MLLP_END = b"\x1c\r"


# 默认字段映射：HL7 v2 段.字段 -> 项目级 OrderEvent 字段
DEFAULT_FIELD_MAP: Dict[str, str] = {
    "order_id": "ORC.2",
    "patient_pseudo_id": "PID.3",
    "atc_code": "RXE.2",
    "prescriber_qual": "ORC.12",
    "order_ts": "ORC.9",
    "dose": "RXE.3",
    "route": "RXE.6",
}

# 默认 fallback 字段映射：主字段缺失时按列表顺序尝试
DEFAULT_FALLBACK_FIELD_MAP: Dict[str, List[str]] = {
    "order_id": ["ORC.3"],
    "patient_pseudo_id": ["PID.4"],
    "atc_code": ["RXE.1"],
    "prescriber_qual": ["RXE.13"],
    "order_ts": ["ORC.15"],
}

# fetch_with_retry 默认配置
DEFAULT_RETRY_ATTEMPTS = 3
DEFAULT_RETRY_BACKOFF_BASE_S = 0.5  # 首次退避 0.5s，指数 1s / 2s


# 默认字段映射 YAML 文件路径（相对 adapters 目录）
DEFAULT_FIELD_MAP_YAML = "field_map.yaml"


# ACK 段代码（与 MSH-3 / MSH-4 命名空间对应；占位 <EXAMPLE_HIS_NAMESPACE>）
ACK_APPLICATION_NAMESPACE = "<EXAMPLE_HIS_NAMESPACE>"
ACK_FACILITY_NAMESPACE = "<EXAMPLE_FACILITY_NAMESPACE>"


@dataclass
class HL7v2Config:
    """HL7 v2 Adapter 配置。

    `source=memory`（默认）：从内存列表读取，用于 demo / 单元测试；
    `source=file`：从 file_dir 中按修改时间倒序读 *.hl7 文件（占位物理导出场景）；
    `source=mllp`：占位 MLLP（最小 TCP 客户端）；默认 dry-run 不发起真实连接。
    """

    source: str = "memory"
    file_dir: Optional[str] = None
    mllp_host: Optional[str] = None
    mllp_port: Optional[int] = None
    encoding: str = "utf-8"
    dry_run_push: bool = True  # push_alert 是否仅记录不真发
    dry_run_mllp: bool = True  # send_ack 是否仅返回编码后的 ACK 字符串不真发
    # fetch_with_retry 配置
    retry_attempts: int = DEFAULT_RETRY_ATTEMPTS
    retry_backoff_base_s: float = DEFAULT_RETRY_BACKOFF_BASE_S
    # 字段映射 YAML 路径（None = 不加载；"" = 相对 adapters 目录默认；绝对路径 = 直接使用）
    field_map_yaml_path: Optional[str] = ""


class HL7v2Adapter(HISAdapter):
    adapter_type = "hl7_v2"

    def __init__(
        self,
        hospital_id: str,
        *,
        config: Optional[HL7v2Config] = None,
        field_map: Optional[Dict[str, str]] = None,
        fallback_field_map: Optional[Dict[str, Sequence[str]]] = None,
        ack_segment_codes: Optional[Dict[str, str]] = None,
        fetch_limit: int = 500,
        timeout_s: float = 5.0,
        on_parse_failure: Optional[OnFailureCallback] = None,
        on_fetch_failure: Optional[OnFailureCallback] = None,
        # 测试钩子：sleep 替身（默认 time.sleep）
        _sleep_fn: Optional[Callable[[float], None]] = None,
    ) -> None:
        super().__init__(hospital_id, fetch_limit=fetch_limit, timeout_s=timeout_s)
        self.config = config or HL7v2Config()
        # 1) 默认映射 2) 调用方注入覆盖 3) YAML 加载覆盖
        self.field_map = dict(field_map or DEFAULT_FIELD_MAP)
        # fallback_field_map：主字段缺失时的备选段
        self.fallback_field_map: Dict[str, List[str]] = {
            k: list(v) for k, v in (fallback_field_map or DEFAULT_FALLBACK_FIELD_MAP).items()
        }
        # ACK 段代码（AA/AE/AR）
        self.ack_segment_codes: Dict[str, str] = dict(
            ack_segment_codes
            or {"accept": "AA", "error": "AE", "reject": "AR"}
        )
        # 加载 YAML 字段映射（如启用）
        yaml_path = self._resolve_yaml_path()
        if yaml_path is not None:
            try:
                loaded = load_field_map_yaml(yaml_path)
                if loaded.field_map:
                    # YAML 覆盖默认（优先级：显式 field_map 参数 > YAML > DEFAULT）
                    for k, v in loaded.field_map.items():
                        # 仅当未通过 __init__ 的 field_map 参数显式给出时，才用 YAML
                        if not (field_map and k in field_map):
                            self.field_map[k] = v
                if loaded.fallback_field_map:
                    for k, v in loaded.fallback_field_map.items():
                        if k not in self.fallback_field_map or not self.fallback_field_map[k]:
                            self.fallback_field_map[k] = list(v)
                if loaded.ack_segment_codes:
                    for k, v in loaded.ack_segment_codes.items():
                        self.ack_segment_codes.setdefault(k, v)
            except AdapterConfigError as exc:
                # YAML 加载失败：仅 log，不抛；保持 in-memory 默认
                logger.warning(
                    "HL7v2 field_map.yaml 加载失败，使用默认映射：%s", exc
                )
        # memory source：内部维护一个 HL7 字符串队列（demo 用），外部可通过 load_messages 注入
        self._memory_messages: List[str] = []
        self._cursor = 0
        self._healthy: bool = True
        # 失败回调（M3 · DLQ 接入点）
        self._on_parse_failure = on_parse_failure
        self._on_fetch_failure = on_fetch_failure
        # sleep 替身（fetch_with_retry 测试用）
        self._sleep_fn = _sleep_fn or time.sleep

    def _resolve_yaml_path(self) -> Optional[Path]:
        """根据 config.field_map_yaml_path 解析 YAML 文件绝对路径。"""
        p = self.config.field_map_yaml_path
        if p is None:
            return None
        if isinstance(p, str) and not p:
            # 默认：adapters/field_map.yaml
            return Path(__file__).parent / DEFAULT_FIELD_MAP_YAML
        if isinstance(p, str) and not os.path.isabs(p):
            # 相对路径：相对 CWD
            return Path.cwd() / p
        return Path(p)

    # ---- 内存 source 测试钩子 ----
    def load_messages(self, messages: List[str]) -> None:
        """注入 HL7 v2 消息（用于 demo / 单元测试）。"""
        self._memory_messages = list(messages)
        self._cursor = 0

    # ---- fetch ----
    def fetch_orders_since(self, since: datetime) -> OrderEventBatch:
        if self.config.source == "memory":
            return self._fetch_from_memory(since)
        if self.config.source == "file":
            return self._fetch_from_file(since)
        if self.config.source == "mllp":
            return self._fetch_from_mllp(since)
        raise AdapterConfigError(
            f"未知 source：{self.config.source!r}",
            adapter_type=self.adapter_type,
        )

    # ---- fetch_with_retry ----
    def fetch_with_retry(self, since: datetime) -> OrderEventBatch:
        """带重试的 fetch_orders_since（3 次指数退避）。

        - AdapterFetchError(retriable=True) → 重试；
        - AdapterFetchError(retriable=False) → 不重试，直接抛；
        - AdapterParseError → 单条解析失败已在内部 DLQ；fetch 整体抛 → 不重试直接抛；
        - 重试用尽仍失败 → 调 on_fetch_failure 回调（DLQ 接入点），然后抛。

        注意：内部单条解析失败的 DLQ 已在 _fetch_from_* 中完成；本函数仅处理
        fetch 阶段整体失败（如 MLLP 连接失败、文件 IO 失败）。
        """
        attempts = max(1, int(self.config.retry_attempts))
        base = max(0.0, float(self.config.retry_backoff_base_s))
        last_exc: Optional[BaseException] = None
        for i in range(attempts):
            try:
                return self.fetch_orders_since(since)
            except AdapterParseError as exc:
                # 解析失败一般不重试（同一份消息重发也是同样结果）
                logger.warning(
                    "HL7v2 fetch_with_retry 解析失败，不重试 hospital_id=%s attempt=%d err=%s",
                    self.hospital_id,
                    i + 1,
                    exc,
                )
                raise
            except AdapterFetchError as exc:
                last_exc = exc
                if not exc.retriable:
                    logger.warning(
                        "HL7v2 fetch_with_retry 非可重试错误，放弃 hospital_id=%s attempt=%d err=%s",
                        self.hospital_id,
                        i + 1,
                        exc,
                    )
                    break
                # 指数退避：base * 2^i
                delay = base * (2 ** i) if i < attempts - 1 else 0.0
                logger.warning(
                    "HL7v2 fetch_with_retry 失败 %d/%d hospital_id=%s delay=%.2fs err=%s",
                    i + 1,
                    attempts,
                    self.hospital_id,
                    delay,
                    exc,
                )
                if delay > 0:
                    self._sleep_fn(delay)
                continue
        # 重试用尽
        if last_exc is not None:
            logger.error(
                "HL7v2 fetch_with_retry 重试用尽 hospital_id=%s err=%s",
                self.hospital_id,
                last_exc,
            )
            if self._on_fetch_failure is not None:
                try:
                    self._on_fetch_failure("", last_exc)
                except Exception as cb_exc:
                    logger.error("on_fetch_failure 回调异常：%s", cb_exc)
            raise last_exc
        # 理论上不会到这里
        raise AdapterFetchError(
            "fetch_with_retry 异常退出",
            adapter_type=self.adapter_type,
            retriable=True,
        )

    def _fetch_from_memory(self, since: datetime) -> OrderEventBatch:
        events: List[OrderEvent] = []
        next_since = since
        truncated = False
        # 防止 fetch_limit 截断时漏标
        if (len(self._memory_messages) - self._cursor) > self.fetch_limit:
            truncated = True
        for raw in self._memory_messages[self._cursor :]:
            if len(events) >= self.fetch_limit:
                truncated = True
                break
            try:
                evt = self._parse_message(raw)
            except AdapterParseError as exc:
                # 单条解析失败：log + DLQ + 跳过；上层（fetch_with_retry）负责重试兜底
                logger.warning(
                    "HL7v2 解析失败 hospital_id=%s segment=%s field=%s err=%s",
                    self.hospital_id,
                    exc.segment,
                    exc.field,
                    exc,
                )
                if self._on_parse_failure is not None:
                    try:
                        self._on_parse_failure(raw, exc)
                    except Exception as cb_exc:  # 回调失败不阻塞主流程
                        logger.error("on_parse_failure 回调异常：%s", cb_exc)
                continue
            # 按时间窗口过滤
            if evt.order_ts < since:
                continue
            events.append(evt)
            if evt.order_ts > next_since:
                next_since = evt.order_ts
        self._cursor += len(events)
        return OrderEventBatch(events=events, next_since=next_since, truncated=truncated)

    def _fetch_from_file(self, since: datetime) -> OrderEventBatch:
        if not self.config.file_dir:
            raise AdapterConfigError(
                "file source 需要 file_dir",
                adapter_type=self.adapter_type,
            )
        d = Path(self.config.file_dir)
        if not d.is_dir():
            fetch_exc = AdapterFetchError(
                f"file_dir 不存在：{d}",
                adapter_type=self.adapter_type,
                retriable=False,
            )
            if self._on_fetch_failure is not None:
                try:
                    self._on_fetch_failure(str(d), fetch_exc)
                except Exception as cb_exc:
                    logger.error("on_fetch_failure 回调异常：%s", cb_exc)
            raise fetch_exc
        messages: List[str] = []
        try:
            for p in sorted(d.glob("*.hl7")):
                messages.append(p.read_text(encoding=self.config.encoding))
        except OSError as exc:
            fetch_exc = AdapterFetchError(
                f"读取 HL7 文件失败：{exc}",
                adapter_type=self.adapter_type,
                retriable=True,
                cause=exc,
            )
            if self._on_fetch_failure is not None:
                try:
                    self._on_fetch_failure(str(d), fetch_exc)
                except Exception as cb_exc:
                    logger.error("on_fetch_failure 回调异常：%s", cb_exc)
            raise fetch_exc from exc
        # 走 memory 路径解析（已实现 _parse_message 与过滤逻辑）
        original = self._memory_messages
        original_cursor = self._cursor
        self._memory_messages = messages
        self._cursor = 0
        try:
            return self._fetch_from_memory(since)
        finally:
            self._memory_messages = original
            self._cursor = original_cursor

    def _fetch_from_mllp(self, since: datetime) -> OrderEventBatch:
        # 占位：真实 MLLP 客户端依赖外部 MLLP 库；此处仅返回空批 + 标 healthy
        logger.debug("HL7v2 MLLP 暂以 dry-run 返回空批 hospital_id=%s", self.hospital_id)
        return OrderEventBatch(events=[], next_since=since, truncated=False)

    # ---- 解析 ----
    def _parse_message(self, raw: str) -> OrderEvent:
        from hl7apy.parser import parse_message  # 延迟导入，失败时 AdapterParseError

        raw_clean = (raw or "").strip()
        if not raw_clean:
            raise AdapterParseError(
                "空消息", adapter_type=self.adapter_type, segment="MSH"
            )
        try:
            msg = parse_message(raw_clean, find_groups=False, validation_level=2)
        except Exception as exc:  # hl7apy 抛 HL7apyException
            raise AdapterParseError(
                f"hl7apy 解析失败：{exc}",
                adapter_type=self.adapter_type,
                segment="MSH",
                cause=exc,
            ) from exc

        # 缓存 message 级 er7 行映射（段名 → 原始行）
        msg_er7 = msg.to_er7()
        seg_lines: Dict[str, str] = {}
        for line in msg_er7.split("\r"):
            if not line:
                continue
            seg_name = line[:3]
            if seg_name.isalpha():
                # 重复段保留首条（避免 OBR/OBX 等覆盖）
                seg_lines.setdefault(seg_name, line)

        # ---- 段取值辅助（单字段取首段 ^ ） ----
        def _read_field(seg: str, field_idx: int) -> str:
            """从 seg_lines 取指定段.字段的值（不做 fallback；空字符串允许）。"""
            line = seg_lines.get(seg)
            if line is None:
                raise AdapterParseError(
                    f"段缺失：{seg}",
                    adapter_type=self.adapter_type,
                    segment=seg,
                )
            parts = line.split("|")
            if field_idx >= len(parts):
                parts = parts + [""] * (field_idx - len(parts) + 1)
            value = parts[field_idx] or ""
            return value.split("^")[0].strip()

        # ---- 段取值辅助（带 fallback） ----
        def _get_with_fallback(name: str, spec: str) -> str:
            """按 spec 取值；若为空，依次按 self.fallback_field_map[name] 备选 spec 顺次尝试。

            全部为空 → 抛 AdapterParseError。
            """
            seg, idx = _split_spec(spec)
            try:
                primary = _read_field(seg, idx)
            except AdapterParseError:
                primary = ""
            if primary:
                return primary
            for fb_spec in self.fallback_field_map.get(name, []) or []:
                try:
                    val = _read_field(*_split_spec(fb_spec))
                except AdapterParseError:
                    continue
                if val:
                    return val
            # 全部为空
            raise AdapterParseError(
                f"字段 {name!r} 在主备映射中均为空（primary={spec}）",
                adapter_type=self.adapter_type,
                segment=seg,
                field=name,
            )

        try:
            order_id = _get_with_fallback("order_id", self.field_map["order_id"])
            patient_pseudo_id = _get_with_fallback(
                "patient_pseudo_id", self.field_map["patient_pseudo_id"]
            )
            atc_raw = _get_with_fallback("atc_code", self.field_map["atc_code"])
            atc_code = self._normalize_atc(atc_raw)
            qual_raw = _get_with_fallback("prescriber_qual", self.field_map["prescriber_qual"])
            prescriber_qual = self._normalize_qual(qual_raw)
            ts_raw = _get_with_fallback("order_ts", self.field_map["order_ts"])
            order_ts = _parse_hl7_datetime(ts_raw)
        except AdapterParseError:
            raise
        except Exception as exc:
            raise AdapterParseError(
                f"字段取值异常：{exc}",
                adapter_type=self.adapter_type,
                cause=exc,
            ) from exc

        # 可选字段
        dose: Optional[str] = None
        route: Optional[str] = None
        try:
            if "dose" in self.field_map:
                dose = _get_with_fallback("dose", self.field_map["dose"])
        except AdapterParseError:
            dose = None
        try:
            if "route" in self.field_map:
                route = _get_with_fallback("route", self.field_map["route"])
        except AdapterParseError:
            route = None

        if not order_id:
            raise AdapterParseError(
                "order_id 为空", adapter_type=self.adapter_type, field="order_id"
            )
        if not atc_code or not OrderEvent.atc5_is_valid(atc_code):
            raise AdapterParseError(
                f"atc_code 缺失或非法：{atc_code!r}",
                adapter_type=self.adapter_type,
                field="atc_code",
            )
        if prescriber_qual not in PRESCRIBER_QUAL_CODES:
            raise AdapterParseError(
                f"prescriber_qual 未识别：{qual_raw!r}（归一后={prescriber_qual!r}）",
                adapter_type=self.adapter_type,
                field="prescriber_qual",
            )

        return OrderEvent(
            order_id=order_id,
            patient_pseudo_id=patient_pseudo_id,
            atc_code=atc_code,
            prescriber_qual=prescriber_qual,
            order_ts=order_ts,
            hospital_id=self.hospital_id,
            source_adapter=self.adapter_type,
            raw_payload=raw_clean[:1024],
            dose=dose,
            route=route,
        )

    # ---- push_alert ----
    def push_alert(self, order_id: str, alert: AlertPayload) -> bool:
        if self.config.dry_run_push:
            logger.info(
                "HL7v2 push_alert dry-run hospital_id=%s order_id=%s decision=%s",
                self.hospital_id,
                order_id,
                alert.decision,
            )
            return True
        # 真实 MLLP 推送占位
        logger.debug(
            "HL7v2 push_alert 未连接 MLLP（dry_run_push=False 但 MLLP 客户端未启用）"
        )
        return False

    # ---- send_ack ----
    def send_ack(
        self,
        original_msg: str,
        status: str = "AA",
        *,
        ack_code: Optional[str] = None,
        error_message: Optional[str] = None,
    ) -> str:
        """构建并发送 HL7 v2 ACK 帧（MSA-1 = status），回包给 HIS。

        参数:
            original_msg: 原始 HL7 v2 消息（必填，用于回填 MSH-10 control id / MSH 命名空间）
            status: "AA" (accept) / "AE" (error) / "AR" (reject)；也接受别名
                    "accept" / "error" / "reject"（按 ack_segment_codes 解析）
            ack_code: 业务层附加错误码（写入 MSA-3，可选）
            error_message: 业务层错误描述（写入 MSA-3 第 2 子段，可选）

        返回:
            编码后的 ACK 字符串（不含 MLLP 帧定界符；调用方按需自行包裹 MLLP_START/END）

        失败:
            - mllp source + dry_run_mllp=False + MLLP 连接失败 → 返回 ACK 字符串但 logger.error
              （best-effort，不抛）
        """
        # 解析 status 别名
        if status in self.ack_segment_codes.values():
            ack_status = status
        elif status in self.ack_segment_codes:
            ack_status = self.ack_segment_codes[status]
        else:
            raise AdapterConfigError(
                f"未知 ACK status：{status!r}（允许 {list(self.ack_segment_codes.values()) + list(self.ack_segment_codes.keys())}）",
                adapter_type=self.adapter_type,
            )
        # 校验 ack_status 必须在已知码中
        valid_codes = {"AA", "AE", "AR", "CA", "CE", "CR"}
        if ack_status not in valid_codes:
            raise AdapterConfigError(
                f"非法 ACK 段代码：{ack_status!r}（允许 {sorted(valid_codes)}）",
                adapter_type=self.adapter_type,
            )
        # 解析原 MSH 命名空间
        ack_msg = self._build_ack_message(
            original_msg=original_msg,
            ack_status=ack_status,
            ack_code=ack_code,
            error_message=error_message,
        )
        # 发送（mllp 模式 + dry_run_mllp=False 时）
        if self.config.source == "mllp" and not self.config.dry_run_mllp:
            sent = self._send_mllp(ack_msg)
            if not sent:
                logger.error(
                    "HL7v2 send_ack MLLP 发送失败 hospital_id=%s status=%s",
                    self.hospital_id,
                    ack_status,
                )
        else:
            logger.debug(
                "HL7v2 send_ack dry-run hospital_id=%s status=%s msg_len=%d",
                self.hospital_id,
                ack_status,
                len(ack_msg),
            )
        return ack_msg

    def _build_ack_message(
        self,
        original_msg: str,
        ack_status: str,
        ack_code: Optional[str] = None,
        error_message: Optional[str] = None,
    ) -> str:
        """构建 ACK 消息体（不含 MLLP 帧定界符）。"""
        raw = (original_msg or "").strip()
        if not raw:
            raise AdapterConfigError(
                "send_ack 需要 original_msg",
                adapter_type=self.adapter_type,
            )
        # 取 MSH-3/4/9/10 命名空间
        first_line = raw.split("\r", 1)[0]
        if not first_line.startswith("MSH"):
            raise AdapterConfigError(
                "send_ack original_msg 缺少 MSH 头",
                adapter_type=self.adapter_type,
            )
        # MSH 段各字段位置：MSH|^~\&|SEND_APP|SEND_FAC|RECV_APP|RECV_FAC|...
        # 字段 1 = encoding chars（保留）
        parts = first_line.split("|")
        if len(parts) < 10:
            raise AdapterConfigError(
                f"send_ack MSH 字段不完整（<10，实际 {len(parts)}）",
                adapter_type=self.adapter_type,
            )
        encoding = parts[1] or "^~\\&"
        send_app = parts[2] or ACK_APPLICATION_NAMESPACE
        send_fac = parts[3] or ACK_FACILITY_NAMESPACE
        recv_app = parts[4] or ACK_APPLICATION_NAMESPACE
        recv_fac = parts[5] or ACK_FACILITY_NAMESPACE
        msg_type = parts[8] or ""
        control_id = parts[9] or ""
        if not msg_type:
            raise AdapterConfigError(
                "send_ack MSH-9 (message_type) 为空",
                adapter_type=self.adapter_type,
            )
        # 构造 ACK 消息类型（MSG_TYPE → ACK_MSG_TYPE）
        if "^" in msg_type:
            main_type, _ = msg_type.split("^", 1)
        else:
            main_type = msg_type
        # 处理 ORM / ORU / ADT 等带触发事件的格式（如 "ORM^O01"）
        if "^" in msg_type:
            ack_type = f"ACK{main_type.split('^')[-1]}" if main_type == "ACK" else f"ACK"
            # 简单化：直接 ACK 即可
            ack_type_full = "ACK"
        else:
            ack_type_full = "ACK"
        # 拼 MSA-3 错误码 / 描述
        msa3 = ""
        if ack_code or error_message:
            msa3 = "^".join(filter(None, [ack_code, error_message]))
        # 生成 timestamp
        ts = datetime.now(tz=timezone.utc).strftime("%Y%m%d%H%M%S")
        # 拼装 MSH + MSA（CR 结尾）
        msh = "|".join(
            [
                "MSH",
                encoding,
                send_app,
                send_fac,
                recv_app,
                recv_fac,
                ts,
                "",
                ack_type_full,
                f"ACK{control_id}"[:20],
                "P",
                "2.5",
            ]
        )
        # MSA 段：MSA-1 (ack code) | MSA-2 (echo control id) | MSA-3 (text message)
        msa = "|".join(filter(None, ["MSA", ack_status, control_id, msa3]))
        return "\r".join([msh, msa])

    def _send_mllp(self, ack_msg: str) -> bool:
        """MLLP 帧发送（best-effort）。失败返回 False，不抛。"""
        host = self.config.mllp_host
        port = self.config.mllp_port
        if not host or not port:
            logger.error(
                "HL7v2 _send_mllp 缺 host/port hospital_id=%s",
                self.hospital_id,
            )
            return False
        try:
            frame = MLLP_START + ack_msg.encode(self.config.encoding) + MLLP_END
            with socket.create_connection(
                (host, int(port)), timeout=self.timeout_s
            ) as sock:
                sock.sendall(frame)
            return True
        except (OSError, socket.timeout) as exc:
            logger.error(
                "HL7v2 _send_mllp 失败 hospital_id=%s host=%s:%d err=%s",
                self.hospital_id,
                host,
                int(port),
                exc,
            )
            return False

    # ---- health / close ----
    def health(self) -> AdapterHealth:
        return AdapterHealth(
            available=self._healthy,
            latency_ms=0.0,
            last_check=datetime.now(tz=timezone.utc),
            detail=f"hl7_v2 source={self.config.source}",
        )

    def close(self) -> None:
        self._memory_messages = []
        self._cursor = 0
        self._healthy = False


# ---- 工具 ----
def _parse_hl7_datetime(raw: str) -> datetime:
    """HL7 v2 时间字段（YYYYMMDDHHMMSS[.SSSS][+/-ZZZZ]） -> datetime。"""
    s = (raw or "").strip()
    if not s:
        raise AdapterParseError(
            "时间字段为空", adapter_type="hl7_v2", field="order_ts"
        )
    fmt_candidates = [
        ("%Y%m%d%H%M%S", 14),
        ("%Y%m%d%H%M", 12),
        ("%Y%m%d%H", 10),
        ("%Y%m%d", 8),
    ]
    for fmt, length in fmt_candidates:
        try:
            dt = datetime.strptime(s[:length], fmt)
            return dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    raise AdapterParseError(
        f"无法解析 HL7 时间：{raw!r}",
        adapter_type="hl7_v2",
        field="order_ts",
    )


def _split_spec(spec: str) -> tuple[str, int]:
    """分割 HL7 v2 段.字段 字符串 → (段名, 1-based 字段号)。"""
    if not spec or "." not in spec:
        raise AdapterConfigError(
            f"非法字段 spec：{spec!r}（期望 'SEG.N' 格式）",
            adapter_type="hl7_v2",
        )
    seg, idx = spec.split(".", 1)
    try:
        return seg, int(idx)
    except ValueError as exc:
        raise AdapterConfigError(
            f"非法字段编号：{spec!r}（期望整数）",
            adapter_type="hl7_v2",
        ) from exc


# ---- 字段映射 YAML 加载 ----
@dataclass
class HL7v2FieldMap:
    """从 YAML 加载的字段映射配置。"""

    field_map: Dict[str, str] = field(default_factory=dict)
    fallback_field_map: Dict[str, List[str]] = field(default_factory=dict)
    ack_segment_codes: Dict[str, str] = field(default_factory=dict)
    schema_version: str = ""
    version: str = ""
    description: str = ""
    adapter_field_map_version: str = ""


def load_field_map_yaml(path: Path) -> HL7v2FieldMap:
    """从 YAML 文件加载字段映射。失败抛 AdapterConfigError。"""
    try:
        import yaml  # 延迟导入；PyYAML 不存在时 AdapterConfigError
    except ImportError as exc:
        raise AdapterConfigError(
            "PyYAML 未安装（pip install pyyaml）",
            adapter_type="hl7_v2",
        ) from exc
    p = Path(path)
    if not p.is_file():
        raise AdapterConfigError(
            f"field_map YAML 文件不存在：{p}",
            adapter_type="hl7_v2",
        )
    try:
        with p.open("r", encoding="utf-8") as fp:
            data = yaml.safe_load(fp) or {}
    except (OSError, yaml.YAMLError) as exc:
        raise AdapterConfigError(
            f"field_map YAML 解析失败：{exc}",
            adapter_type="hl7_v2",
        ) from exc
    if not isinstance(data, dict):
        raise AdapterConfigError(
            f"field_map YAML 顶层必须是 dict，实际 {type(data).__name__}",
            adapter_type="hl7_v2",
        )
    raw_field_map = data.get("field_map") or {}
    raw_fallback = data.get("fallback_field_map") or {}
    raw_ack = data.get("ack_segment_codes") or {}
    # 类型校验
    if not isinstance(raw_field_map, dict):
        raise AdapterConfigError(
            "field_map YAML: 'field_map' 必须是 dict",
            adapter_type="hl7_v2",
        )
    if not isinstance(raw_fallback, dict):
        raise AdapterConfigError(
            "field_map YAML: 'fallback_field_map' 必须是 dict",
            adapter_type="hl7_v2",
        )
    if not isinstance(raw_ack, dict):
        raise AdapterConfigError(
            "field_map YAML: 'ack_segment_codes' 必须是 dict",
            adapter_type="hl7_v2",
        )
    # 校验 spec 格式
    for name, spec in raw_field_map.items():
        if not isinstance(spec, str) or "." not in spec:
            raise AdapterConfigError(
                f"field_map YAML: field_map['{name}']={spec!r} 非法（需 'SEG.N' 格式）",
                adapter_type="hl7_v2",
            )
    for name, lst in raw_fallback.items():
        if not isinstance(lst, list):
            raise AdapterConfigError(
                f"field_map YAML: fallback_field_map['{name}'] 必须是 list",
                adapter_type="hl7_v2",
            )
        for spec in lst:
            if not isinstance(spec, str) or "." not in spec:
                raise AdapterConfigError(
                    f"field_map YAML: fallback_field_map['{name}'] 含非法 spec {spec!r}",
                    adapter_type="hl7_v2",
                )
    return HL7v2FieldMap(
        field_map=dict(raw_field_map),
        fallback_field_map={k: list(v) for k, v in raw_fallback.items()},
        ack_segment_codes=dict(raw_ack),
        schema_version=str(data.get("schema_version", "")),
        version=str(data.get("version", "")),
        description=str(data.get("description", "")),
        adapter_field_map_version=str(data.get("adapter_field_map_version", "")),
    )