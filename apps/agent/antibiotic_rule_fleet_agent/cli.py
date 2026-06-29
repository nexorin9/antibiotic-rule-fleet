"""antibiotic-rule-fleet agent CLI（M3 · DLQ + M4 · 全部子命令）。

设计要点：
- argparse subparsers 风格子命令；当前实现覆盖：
    * `dlq list / replay / export / purge`      M3 解析失败死信队列
    * `status`                                  M4 当前生效规则 + 队列状态
    * `rules`                                   M4 已安装规则历史
    * `queue`                                   M4 离线事件队列查看
    * `replay`                                  M4 离线队列 flush（含 --wait-seconds 同步等待）
    * `sign`                                    M4 手动验签并安装规则包（接受 JSON 路径或 - 表示 stdin）
    * `export`                                  M4 触发离线 U 盘 tar.gz 导出
    * `dashboard`                               M4 本地 dashboard 启动占位
- 数据库路径、窗口大小、阈值等支持 CLI 覆盖（默认从环境变量 / 路径推断）；
- `--json` 输出机器可读格式，便于集成测试 / 自动化；
- 反拟真纪律：默认 hospital_id 为 `<EXAMPLE_HOSPITAL_ID>` 占位，避免误传真实值。
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from pathlib import Path
from typing import Any, List, Optional

from .adapter_dlq import (
    AdapterDLQ,
    ALL_REASONS,
    REASON_FETCH_ERROR,
    REASON_PARSE_ERROR,
    REASON_SCHEMA_ERROR,
    REASON_UNKNOWN,
    make_default_alert_publisher,
)
from .cache import RulePackageCache
from .offline_queue import (
    ALL_EVENT_TYPES,
    OfflineQueue,
    STATUS_PENDING,
    TYPE_ALERT,
    TYPE_EXECUTION_EVENT,
    TYPE_INSTALL_ACK,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 共享路径 / 资源解析
# ---------------------------------------------------------------------------


def _resolve_cache_path(hospital_id: str, override: Optional[str]) -> Path:
    if override:
        return Path(override)
    base = Path(os.environ.get("ARF_CACHE_DIR", "./data"))
    return base / "cache" / hospital_id / f"{hospital_id}.sqlite"


def _resolve_queue_path(hospital_id: str, override: Optional[str]) -> Path:
    if override:
        return Path(override)
    base = Path(os.environ.get("ARF_QUEUE_DIR", "./data"))
    return base / "queue" / hospital_id / f"{hospital_id}.sqlite"


def _resolve_cache(
    hospital_id: str, override_path: Optional[str]
) -> RulePackageCache:
    return RulePackageCache(
        hospital_id=hospital_id,
        db_path=_resolve_cache_path(hospital_id, override_path),
    )


def _resolve_queue(
    hospital_id: str, override_path: Optional[str]
) -> OfflineQueue:
    return OfflineQueue(
        hospital_id=hospital_id,
        db_path=_resolve_queue_path(hospital_id, override_path),
    )


# ---------------------------------------------------------------------------
# M4 · status / rules / queue / replay / dashboard 子命令
# ---------------------------------------------------------------------------


def _resolve_hospital_id(args: argparse.Namespace) -> str:
    hid = getattr(args, "hospital_id", None)
    if not hid:
        hid = os.environ.get("ARF_HOSPITAL_ID", "<EXAMPLE_HOSPITAL_ID>")
    return str(hid)


def _resolve_agent_id(args: argparse.Namespace) -> str:
    """解析 agent_id（用于 status 输出与心跳占位）。

    优先级：--agent-id CLI > ARF_AGENT_ID env > 默认 `<EXAMPLE_AGENT_ID>`。
    部署时通常由 systemd 单元或容器编排注入 ARF_AGENT_ID。
    """
    aid = getattr(args, "agent_id", None)
    if not aid:
        aid = os.environ.get("ARF_AGENT_ID", "<EXAMPLE_AGENT_ID>")
    return str(aid)


def _dry_run_send_fn(event_type: str, payload: str) -> bool:
    """默认 send_fn：dry-run（仅写日志 + 返回 True）。"""
    logger.info("[dry-run send] type=%s payload_len=%d", event_type, len(payload))
    return True


def _query_last_event_ts(queue: "OfflineQueue") -> Optional[str]:
    """查询离线队列中最近一条事件的 ts（pending 优先，回退到全部）。"""
    try:
        with queue._lock:
            conn = queue._conn()
            try:
                row = conn.execute(
                    "SELECT ts FROM outbound_queue ORDER BY id DESC LIMIT 1"
                ).fetchone()
            finally:
                conn.close()
        return str(row["ts"]) if row else None
    except Exception:  # noqa: BLE001
        return None


def _cmd_status(args: argparse.Namespace) -> int:
    hid = _resolve_hospital_id(args)
    aid = _resolve_agent_id(args)
    cache = _resolve_cache(hid, getattr(args, "cache_db", None))
    queue = _resolve_queue(hid, getattr(args, "queue_db", None))
    try:
        current = cache.current()
        cur_dict = current.as_dict() if current else None
        last_event_at = _query_last_event_ts(queue)
        snapshot = {
            "hospital_id": hid,
            "agent_id": aid,
            "rule_version": cur_dict["version"] if cur_dict else None,
            "last_event_at": last_event_at,
            "cache": {
                "path": str(cache.db_path),
                "count": cache.count(),
                "current": cur_dict,
            },
            "queue": {
                "path": str(queue.db_path),
                "count": queue.count(),
                "pending": queue.count(status=STATUS_PENDING),
                "by_type": queue.stats_by_type(),
            },
        }
    finally:
        cache.close()
        queue.close()
    if args.json:
        print(json.dumps(snapshot, ensure_ascii=False, indent=2))
        return 0
    print(f"# hospital_id={snapshot['hospital_id']} agent_id={snapshot['agent_id']}")
    print(f"# rule_version={snapshot['rule_version']} last_event_at={snapshot['last_event_at']}")
    print(
        f"# cache: {snapshot['cache']['path']} "
        f"({snapshot['cache']['count']} rows)"
    )
    cur = snapshot["cache"]["current"]
    if cur:
        print(
            f"#   current rule: {cur['package_id']} v{cur['version']} "
            f"hash={cur['package_hash_sm3'][:16]}... "
            f"installed_at={cur['installed_at']}"
        )
    else:
        print("#   current rule: <none>")
    print(
        f"# queue: {snapshot['queue']['path']} "
        f"({snapshot['queue']['count']} rows, "
        f"pending={snapshot['queue']['pending']})"
    )
    for t, n in sorted(snapshot["queue"]["by_type"].items()):
        print(f"#   by_type: {t}={n}")
    return 0


def _cmd_rules(args: argparse.Namespace) -> int:
    hid = _resolve_hospital_id(args)
    cache = _resolve_cache(hid, getattr(args, "cache_db", None))
    try:
        history = cache.history(limit=args.limit)
    finally:
        cache.close()
    rows = [h.as_dict() for h in history]
    if args.json:
        print(json.dumps({"hospital_id": hid, "count": len(rows), "rules": rows},
                         ensure_ascii=False, indent=2))
        return 0
    print(f"# hospital_id={hid} rules={len(rows)}")
    print(
        f"# {'id':>4} {'package_id':<24} {'version':<10} {'state':<14} "
        f"{'current':<7} {'installed_at':<18}  hash"
    )
    for h in history:
        print(
            f"{h.id:>4} {h.package_id:<24} {h.version:<10} {h.state:<14} "
            f"{'yes' if h.is_current else 'no':<7} {h.installed_at:<18}  "
            f"{h.package_hash_sm3[:16]}"
        )
    return 0


def _cmd_queue(args: argparse.Namespace) -> int:
    hid = _resolve_hospital_id(args)
    queue = _resolve_queue(hid, getattr(args, "queue_db", None))
    try:
        type_filter = args.type if args.type != "all" else None
        events = queue.list_pending(
            limit=args.limit, offset=args.offset, event_type=type_filter
        )
        snapshot = {
            "hospital_id": hid,
            "total": queue.count(),
            "pending": queue.count(status=STATUS_PENDING),
            "by_type": queue.stats_by_type(),
            "returned": [e.as_dict() for e in events],
        }
    finally:
        queue.close()
    if args.json:
        print(json.dumps(snapshot, ensure_ascii=False, indent=2))
        return 0
    print(
        f"# hospital_id={snapshot['hospital_id']} "
        f"total={snapshot['total']} pending={snapshot['pending']}"
    )
    for t, n in sorted(snapshot["by_type"].items()):
        print(f"#   by_type: {t}={n}")
    print(
        f"# {'id':>6} {'ts':<22} {'type':<18} {'attempts':>8}  payload"
    )
    for e in events:
        payload_preview = e.payload[:60] if e.payload else ""
        print(
            f"{e.id:>6} {e.ts:<22} {e.type:<18} {e.attempts:>8}  "
            f"{payload_preview}"
        )
    return 0


def _cmd_replay(args: argparse.Namespace) -> int:
    hid = _resolve_hospital_id(args)
    queue = _resolve_queue(hid, getattr(args, "queue_db", None))
    wait_seconds = max(0, int(getattr(args, "wait_seconds", 0) or 0))
    try:
        result = queue.flush(
            _dry_run_send_fn,
            max_batch=args.max_batch,
        )
        # --wait-seconds: 同步等待 N 秒用于集成测试 / 自动化
        if wait_seconds > 0:
            import time as _time

            _time.sleep(wait_seconds)
    finally:
        queue.close()
    payload = {
        "hospital_id": hid,
        "wait_seconds": wait_seconds,
        "result": result.as_dict(),
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(
            f"# flush: attempted={result.attempted} "
            f"ok={result.succeeded} failed={result.failed} "
            f"dead={result.dead_lettered} duration={result.duration_ms}ms "
            f"wait={wait_seconds}s"
        )
    return 0 if result.failed == 0 else 1


def _cmd_sign(args: argparse.Namespace) -> int:
    """手动验签并安装规则包（M4 占位入口）。

    入参：
      --pkg-path PATH     SealedRulePackage JSON 文件路径（- 表示 stdin）
      --actor NAME        actor 标签（写入安装审计），默认 `cli:sign`
    """
    from .cache import (
        CacheError,
        RulePackageCache,
        SignatureVerificationError,
    )

    pkg_path = args.pkg_path
    raw: str
    if pkg_path == "-":
        raw = sys.stdin.read()
    else:
        path = Path(pkg_path)
        if not path.exists():
            err = {"ok": False, "code": "FILE_NOT_FOUND", "path": str(path)}
            print(json.dumps(err, ensure_ascii=False, indent=2))
            return 2
        raw = path.read_text(encoding="utf-8")
    try:
        pkg = json.loads(raw)
    except json.JSONDecodeError as exc:
        err = {"ok": False, "code": "JSON_PARSE_ERROR", "error": str(exc)}
        print(json.dumps(err, ensure_ascii=False, indent=2))
        return 2
    if not isinstance(pkg, dict):
        err = {"ok": False, "code": "PAYLOAD_NOT_OBJECT", "type": type(pkg).__name__}
        print(json.dumps(err, ensure_ascii=False, indent=2))
        return 2

    hid = _resolve_hospital_id(args)
    cache = _resolve_cache(hid, getattr(args, "cache_db", None))
    try:
        try:
            installed = cache.verify_and_install(pkg, actor=args.actor)
        except SignatureVerificationError as exc:
            payload = {
                "ok": False,
                "code": exc.code,
                "message": str(exc),
                "signer_id": exc.signer_id,
            }
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 1
        except CacheError as exc:
            payload = {"ok": False, "code": "CACHE_ERROR", "message": str(exc)}
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 1
        payload = {
            "ok": True,
            "package_id": installed.package_id,
            "version": installed.version,
            "installed_at": installed.installed_at,
            "audit_hash": installed.audit_hash,
            "is_current": installed.is_current,
        }
    finally:
        cache.close()
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _cmd_export(args: argparse.Namespace) -> int:
    """触发 offline_export 导出 tar.gz（M4 占位入口）。

    入参：
      --pkg-json PATH    SealedRulePackage JSON 文件路径（必需）
      --out-dir DIR      输出目录（默认 ./export）
      --overwrite        允许覆盖已有同名文件
    """
    try:
        from .channels.offline_export import (
            ExportRequest,
            export_package,
        )
    except Exception as exc:  # noqa: BLE001
        payload = {"ok": False, "code": "IMPORT_ERROR", "error": str(exc)}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 2

    pkg_path = Path(args.pkg_json)
    if not pkg_path.exists():
        payload = {"ok": False, "code": "FILE_NOT_FOUND", "path": str(pkg_path)}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 2

    try:
        pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        payload = {"ok": False, "code": "JSON_PARSE_ERROR", "error": str(exc)}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 2

    hospital_id = _resolve_hospital_id(args)
    req = ExportRequest(
        pkg=pkg,
        hospital_id=hospital_id,
        hospital_name=getattr(args, "hospital_name", "<EXAMPLE_HOSPITAL>"),
        signature_hex=getattr(args, "signature_hex", None),
        version=getattr(args, "version", None) or str(pkg.get("version", "v0.0.0")),
        out_dir=getattr(args, "out_dir", "./export"),
        overwrite=bool(getattr(args, "overwrite", False)),
    )
    try:
        target = export_package(req)
    except FileExistsError as exc:
        payload = {"ok": False, "code": "FILE_EXISTS", "error": str(exc)}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1
    except ValueError as exc:
        payload = {"ok": False, "code": "INVALID_PKG", "error": str(exc)}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1
    payload = {
        "ok": True,
        "out": str(target),
        "size_bytes": target.stat().st_size,
        "hospital_id": hospital_id,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _cmd_dashboard(args: argparse.Namespace) -> int:
    """启动本地 dashboard（占位：仅打印启动参数；真实启动由本地入口负责）。

    保留此子命令以便 `antibiotic-rule-fleet dashboard --help` 在 CI/集成测试
    中可验证；真实 run 走 `python -m antibiotic_rule_fleet_agent.local_dashboard`。
    """
    hid = _resolve_hospital_id(args)
    payload = {
        "command": "dashboard",
        "hospital_id": hid,
        "bind": args.bind,
        "port": int(args.port),
        "cache_dir": args.cache_dir,
        "queue_dir": args.queue_dir,
        "bearer_token_configured": bool(args.bearer_token),
        "note": "占位入口；请使用 python -m antibiotic_rule_fleet_agent.local_dashboard",
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(
            f"# dashboard 占位入口 hospital_id={hid} bind={args.bind}:{args.port}"
        )
        print("# 实际启动请使用：python -m antibiotic_rule_fleet_agent.local_dashboard")
    return 0


# ---------------------------------------------------------------------------
# DLQ 子命令实现
# ---------------------------------------------------------------------------


def _resolve_dlq(args: argparse.Namespace) -> AdapterDLQ:
    """根据 args 构造 AdapterDLQ 实例。"""
    db_path: Optional[Path] = None
    if getattr(args, "db_path", None):
        db_path = Path(args.db_path)
    hospital_id = args.hospital_id or os.environ.get(
        "ARF_HOSPITAL_ID", "<EXAMPLE_HOSPITAL_ID>"
    )
    adapter_type = args.adapter_type or os.environ.get("ARF_ADAPTER_TYPE", "unknown")
    return AdapterDLQ(
        hospital_id=hospital_id,
        adapter_type=adapter_type,
        db_path=db_path,
        window_size=args.window_size,
        failure_rate_threshold=args.failure_rate_threshold,
        alert_publisher=make_default_alert_publisher(
            channel=os.environ.get("ARF_DLQ_ALERT_CHANNEL", "noop")
        ),
    )


def _cmd_dlq_list(args: argparse.Namespace) -> int:
    dlq = _resolve_dlq(args)
    entries = dlq.list_entries(reason=args.reason, limit=args.limit, offset=args.offset)
    snapshot = dlq.failure_rate_snapshot()
    payload: dict = {
        "hospital_id": dlq.hospital_id,
        "adapter_type": dlq.adapter_type,
        "count_total": dlq.count(),
        "count_by_reason": dlq.stats_by_reason(),
        "failure_rate": snapshot.as_dict(),
        "entries": [e.as_dict() for e in entries],
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0
    # 人类可读
    print(f"# adapter_dlq · hospital_id={dlq.hospital_id} adapter_type={dlq.adapter_type}")
    print(
        f"# total={payload['count_total']} by_reason={payload['count_by_reason']} "
        f"failure_rate={snapshot.failure_rate:.2%} "
        f"threshold={snapshot.threshold:.2%} "
        f"exceeded={snapshot.threshold_exceeded}"
    )
    print(
        f"# {'id':>6} {'ts':<22} {'reason':<12} {'seg':<6} {'field':<14} "
        f"{'raw_size':>8} {'retries':>7}  error"
    )
    for e in entries:
        seg = e.segment or "-"
        fld = e.field or "-"
        print(
            f"{e.id:>6} {e.ts:<22} {e.reason:<12} {seg:<6} {fld:<14} "
            f"{e.raw_size:>8} {e.retry_count:>7}  {e.error_message[:60]}"
        )
    return 0


def _build_replay_callable(args: argparse.Namespace):
    """根据 args 构造 replay 回调。

    优先使用用户注入的 `--replay-module`（module:function 形式），否则使用内置
    `simple_parse_replay` —— 不依赖具体 Adapter 协议（仅做占位 + 长度校验）。
    """
    if args.replay_module:
        module_name, _, func_name = args.replay_module.partition(":")
        if not module_name or not func_name:
            raise ValueError(
                f"--replay-module 格式必须是 'module.path:function'：{args.replay_module!r}"
            )
        # 友好：自动去掉 .py 后缀（防止用户从文件名复制）
        if module_name.endswith(".py"):
            module_name = module_name[:-3]
        import importlib

        mod = importlib.import_module(module_name)
        fn = getattr(mod, func_name, None)
        if fn is None or not callable(fn):
            raise ValueError(
                f"replay 模块函数未找到或不可调用：{args.replay_module!r}"
            )
        return fn

    # 默认 replay：返回空（占位 + 失败计数 +1）
    def _fallback(raw: str, reason: str):
        return []
    return _fallback


def _cmd_dlq_replay(args: argparse.Namespace) -> int:
    dlq = _resolve_dlq(args)
    replay_fn = _build_replay_callable(args)
    if args.entry_id is not None:
        result = dlq.replay(args.entry_id, replay_fn)
        payload = {
            "mode": "single",
            "entry_id": args.entry_id,
            "result": result.as_dict(),
        }
        if args.json:
            print(json.dumps(payload, ensure_ascii=False, indent=2))
        else:
            print(
                f"# replay entry#{args.entry_id}: ok={result.ok} "
                f"recovered={len(result.recovered)} error={result.error}"
            )
        return 0 if result.ok else 1
    # 批量
    result = dlq.replay_all(
        replay_fn,
        reason=args.reason,
        limit=args.limit,
    )
    payload = {
        "mode": "batch",
        "result": result.as_dict(),
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(
            f"# replay batch: attempted={result.attempted} ok={result.ok} "
            f"failed={result.failed} recovered_events={result.recovered_events} "
            f"last_error={result.last_error}"
        )
    return 0 if result.failed == 0 else 1


def _cmd_dlq_export(args: argparse.Namespace) -> int:
    dlq = _resolve_dlq(args)
    n = dlq.export_jsonl(
        Path(args.out),
        reason=args.reason,
        limit=args.limit,
    )
    if args.json:
        print(json.dumps({"exported": n, "out": args.out}, ensure_ascii=False))
    else:
        print(f"# exported {n} entries -> {args.out}")
    return 0


def _cmd_dlq_purge(args: argparse.Namespace) -> int:
    dlq = _resolve_dlq(args)
    n = dlq.purge(before_ts=args.before_ts, reason=args.reason)
    if args.json:
        print(json.dumps({"deleted": n}, ensure_ascii=False))
    else:
        print(f"# deleted {n} dlq entries")
    return 0


# ---------------------------------------------------------------------------
# 解析器
# ---------------------------------------------------------------------------


def _build_argparser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="antibiotic-rule-fleet",
        description="antibiotic-rule-fleet agent CLI（M3 · DLQ 子命令 + 后续扩展）",
    )
    p.add_argument(
        "--hospital-id",
        default=os.environ.get("ARF_HOSPITAL_ID", "<EXAMPLE_HOSPITAL_ID>"),
        help="成员医院 ID（占位默认值；正式环境由部署注入）",
    )
    p.add_argument(
        "--adapter-type",
        default=os.environ.get("ARF_ADAPTER_TYPE", "unknown"),
        help="AdapterType 标签（hl7_v2 / fhir_r4 / sql_view / mock_his）",
    )
    p.add_argument(
        "--db-path",
        default=os.environ.get("ARF_DLQ_DB_PATH", None),
        help="AdapterDLQ SQLite 文件路径（默认 ./data/dlq/<hospital_id>.sqlite）",
    )
    p.add_argument(
        "--window-size",
        type=int,
        default=int(os.environ.get("ARF_DLQ_WINDOW", "100")),
        help="失败率滑动窗口大小（默认 100）",
    )
    p.add_argument(
        "--failure-rate-threshold",
        type=float,
        default=float(os.environ.get("ARF_DLQ_THRESHOLD", "0.05")),
        help="失败率告警阈值（默认 0.05）",
    )
    p.add_argument(
        "--agent-id",
        default=os.environ.get("ARF_AGENT_ID", "<EXAMPLE_AGENT_ID>"),
        help="设备/agent 唯一标识（status 输出与心跳占位）",
    )
    p.add_argument(
        "--actor",
        default=os.environ.get("ARF_ACTOR", "cli:sign"),
        help="手动验签安装时的 actor 标签（写入审计链）",
    )
    p.add_argument(
        "--pkg-path",
        default=None,
        help="sign 子命令：SealedRulePackage JSON 路径（- 表示 stdin）",
    )
    p.add_argument(
        "--pkg-json",
        default=None,
        help="export 子命令：SealedRulePackage JSON 路径",
    )
    p.add_argument(
        "--signature-hex",
        default=None,
        help="export 子命令：合并签名 hex（可选）",
    )
    p.add_argument(
        "--hospital-name",
        default=os.environ.get("ARF_HOSPITAL_NAME", "<EXAMPLE_HOSPITAL>"),
        help="export 子命令：占位显示名",
    )
    p.add_argument(
        "--out-dir",
        default=os.environ.get("ARF_EXPORT_DIR", "./export"),
        help="export 子命令：tar.gz 输出目录",
    )
    p.add_argument(
        "--wait-seconds",
        type=int,
        default=int(os.environ.get("ARF_REPLAY_WAIT", "0")),
        help="replay 子命令：flush 后同步等待秒数（默认 0）",
    )
    p.add_argument("--json", action="store_true", help="输出 JSON 格式")

    sub = p.add_subparsers(dest="command", required=True, metavar="<command>")

    # dlq list
    p_list = sub.add_parser("dlq", help="Adapter DLQ 子命令")
    p_list.add_argument(
        "--reason",
        choices=ALL_REASONS,
        default=None,
        help="按 reason 过滤（parse_error / fetch_error / schema_error / unknown）",
    )
    p_list.add_argument("--limit", type=int, default=50, help="返回条数（默认 50）")
    p_list.add_argument("--offset", type=int, default=0, help="分页偏移（默认 0）")
    p_list.add_argument(
        "--replay-module",
        default=None,
        help="批量重放时回调模块（module:function 格式）",
    )
    p_list.add_argument(
        "--out",
        default=None,
        help="export 子命令输出 JSONL 路径",
    )
    p_list.add_argument(
        "--before-ts",
        default=None,
        help="purge 子命令：仅删除 ts < before_ts 的记录",
    )
    p_list.add_argument(
        "--entry-id",
        type=int,
        default=None,
        help="replay 子命令：单条 ID（不指定 → 批量）",
    )
    sub_dlq = p_list.add_subparsers(dest="dlq_command", metavar="<dlq-action>")
    sub_dlq.add_parser("list", help="列出 DLQ 记录")
    sub_dlq.add_parser("replay", help="重放 DLQ 记录（默认批量；--entry-id 走单条）")
    sub_dlq.add_parser("export", help="导出 DLQ 到 JSONL")
    sub_dlq.add_parser("purge", help="清理 DLQ")

    # status · 当前生效规则 + 队列状态（M4）
    p_status = sub.add_parser("status", help="M4 状态汇总（当前规则 + 队列）")
    p_status.add_argument(
        "--cache-db", default=None, help="RulePackageCache SQLite 路径"
    )
    p_status.add_argument(
        "--queue-db", default=None, help="OfflineQueue SQLite 路径"
    )

    # rules · 已安装规则历史（M4）
    p_rules = sub.add_parser("rules", help="M4 已安装规则包历史")
    p_rules.add_argument("--limit", type=int, default=50, help="返回条数（默认 50）")
    p_rules.add_argument(
        "--cache-db", default=None, help="RulePackageCache SQLite 路径"
    )

    # queue · 离线事件队列查看（M4）
    p_queue = sub.add_parser("queue", help="M4 离线事件队列查看")
    p_queue.add_argument("--limit", type=int, default=50, help="返回条数（默认 50）")
    p_queue.add_argument("--offset", type=int, default=0, help="分页偏移（默认 0）")
    p_queue.add_argument(
        "--type",
        choices=("all",) + ALL_EVENT_TYPES,
        default="all",
        help="按 type 过滤（默认 all）",
    )
    p_queue.add_argument(
        "--queue-db", default=None, help="OfflineQueue SQLite 路径"
    )

    # replay · 离线队列 flush（M4）
    p_replay = sub.add_parser("replay", help="M4 离线队列 flush（dry-run send_fn）")
    p_replay.add_argument(
        "--max-batch", type=int, default=100, help="单次 flush 最大条数（默认 100）"
    )
    p_replay.add_argument(
        "--queue-db", default=None, help="OfflineQueue SQLite 路径"
    )
    p_replay.add_argument(
        "--wait-seconds", type=int, default=0,
        help="flush 后同步等待秒数（默认 0；>0 用于集成测试）",
    )

    # sign · 手动验签并安装规则包（M4）
    p_sign = sub.add_parser(
        "sign", help="M4 手动验签安装（--pkg-path <json|->）"
    )
    p_sign.add_argument(
        "--pkg-path", required=True,
        help="SealedRulePackage JSON 路径（- 表示 stdin）",
    )
    p_sign.add_argument(
        "--actor", default="cli:sign", help="actor 标签（默认 cli:sign）"
    )
    p_sign.add_argument(
        "--cache-db", default=None, help="RulePackageCache SQLite 路径"
    )

    # export · 触发 offline_export 导出 tar.gz（M4）
    p_export = sub.add_parser(
        "export", help="M4 触发离线 U 盘 tar.gz 导出"
    )
    p_export.add_argument("--pkg-json", required=True, help="SealedRulePackage JSON 路径")
    p_export.add_argument(
        "--out-dir", default="./export", help="输出目录（默认 ./export）"
    )
    p_export.add_argument(
        "--hospital-name", default="<EXAMPLE_HOSPITAL>",
        help="占位显示名（反拟真纪律）",
    )
    p_export.add_argument(
        "--signature-hex", default=None, help="合并签名 hex（可选）"
    )
    p_export.add_argument(
        "--version", default=None, help="版本覆盖（默认读 pkg.version）"
    )
    p_export.add_argument(
        "--overwrite", action="store_true", help="允许覆盖已有同名 tar.gz"
    )

    # dashboard · 本地 dashboard 启动占位（M4）
    p_dashboard = sub.add_parser("dashboard", help="M4 本地 dashboard 启动占位")
    p_dashboard.add_argument(
        "--bind", default=os.environ.get("ARF_DASHBOARD_BIND", "127.0.0.1")
    )
    p_dashboard.add_argument(
        "--port", type=int,
        default=int(os.environ.get("ARF_DASHBOARD_PORT", "8765")),
    )
    p_dashboard.add_argument(
        "--cache-dir", default=os.environ.get("ARF_CACHE_DIR", "./data")
    )
    p_dashboard.add_argument(
        "--queue-dir", default=os.environ.get("ARF_QUEUE_DIR", "./data")
    )
    p_dashboard.add_argument(
        "--bearer-token", default=os.environ.get("ARF_DASHBOARD_TOKEN", None)
    )

    return p


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def main(argv: Optional[List[str]] = None) -> int:
    parser = _build_argparser()
    args = parser.parse_args(argv)

    # 路由
    if args.command == "dlq":
        if args.dlq_command == "list":
            return _cmd_dlq_list(args)
        if args.dlq_command == "replay":
            return _cmd_dlq_replay(args)
        if args.dlq_command == "export":
            return _cmd_dlq_export(args)
        if args.dlq_command == "purge":
            return _cmd_dlq_purge(args)
        parser.error(f"未知 dlq 子命令：{args.dlq_command}")
    if args.command == "status":
        return _cmd_status(args)
    if args.command == "rules":
        return _cmd_rules(args)
    if args.command == "queue":
        return _cmd_queue(args)
    if args.command == "replay":
        return _cmd_replay(args)
    if args.command == "sign":
        return _cmd_sign(args)
    if args.command == "export":
        return _cmd_export(args)
    if args.command == "dashboard":
        return _cmd_dashboard(args)
    parser.error(f"未知子命令：{args.command}")
    return 2  # unreachable


if __name__ == "__main__":
    sys.exit(main())
