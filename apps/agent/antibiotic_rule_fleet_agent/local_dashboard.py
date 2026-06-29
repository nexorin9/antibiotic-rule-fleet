"""antibiotic-rule-fleet · 本地 dashboard（M4 · 药剂科可见极简 Web）。

设计要点：
- **极简 Flask Web**：仅药剂科可见（接入层 IP 白名单 + Bearer token 占位）；
- **数据源**：
    * 规则缓存（cache.RulePackageCache.current）→ 当前生效规则版本 + 摘要
    * 离线队列（offline_queue.OfflineQueue）→ 队列长度 + 按类型分布
    * 拦截决策摘要（直接从 cache + queue 派生，不另存表）
- **路由**：
    * GET /            HTML 表格视图（人读）
    * GET /api/status  JSON 状态（机器读）
    * GET /healthz     健康检查（liveness）
- **反拟真纪律**：默认 hospital_id 为 `<EXAMPLE_HOSPITAL_ID>`；
  任何返回字段不出现真实 patient_id / order_id / 真实药名。
- **可注入**：cache / queue / hospital_id / token 全部支持 __init__ 注入，
  便于单测；默认从环境变量 / 默认路径推断。
"""
from __future__ import annotations

import hmac
import json
import logging
import os
from dataclasses import dataclass
from http import HTTPStatus
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

from flask import Flask, Response, jsonify, request

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 状态汇总
# ---------------------------------------------------------------------------


@dataclass
class LocalDashboardSnapshot:
    hospital_id: str
    current_rule: Optional[Dict[str, Any]]
    queue_total: int
    queue_pending: int
    queue_by_type: Dict[str, int]
    cache_count: int
    cursor_ts: Optional[str] = None

    def as_dict(self) -> Dict[str, Any]:
        return {
            "hospital_id": self.hospital_id,
            "current_rule": self.current_rule,
            "queue_total": self.queue_total,
            "queue_pending": self.queue_pending,
            "queue_by_type": dict(self.queue_by_type),
            "cache_count": self.cache_count,
            "cursor_ts": self.cursor_ts,
        }


def collect_snapshot(
    *,
    hospital_id: str,
    cache: Any,
    queue: Any,
    cursor_ts: Optional[str] = None,
) -> LocalDashboardSnapshot:
    """从 cache + queue 派生 dashboard 快照（不依赖 Flask，便于复用）。"""
    current = cache.current() if cache is not None else None
    cur_dict: Optional[Dict[str, Any]] = None
    if current is not None:
        cur_dict = current.as_dict()
    return LocalDashboardSnapshot(
        hospital_id=hospital_id,
        current_rule=cur_dict,
        queue_total=(queue.count() if queue is not None else 0),
        queue_pending=(
            queue.count(status="pending") if queue is not None else 0
        ),
        queue_by_type=(
            queue.stats_by_type() if queue is not None else {}
        ),
        cache_count=(cache.count() if cache is not None else 0),
        cursor_ts=cursor_ts,
    )


# ---------------------------------------------------------------------------
# HTML 渲染（极简，零依赖）
# ---------------------------------------------------------------------------


_HTML_TEMPLATE = """<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>antibiotic-rule-fleet · 本地 dashboard</title>
  <style>
    body {{ font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; margin: 24px; color: #222; }}
    h1 {{ font-size: 18px; margin: 0 0 16px 0; }}
    .meta {{ color: #666; font-size: 12px; margin-bottom: 24px; }}
    table {{ border-collapse: collapse; width: 100%; margin-bottom: 24px; }}
    th, td {{ border: 1px solid #ddd; padding: 6px 10px; font-size: 13px; text-align: left; }}
    th {{ background: #f4f6fa; font-weight: 600; }}
    tr:nth-child(even) td {{ background: #fafbff; }}
    code {{ background: #f0f0f4; padding: 1px 4px; border-radius: 3px; }}
    .empty {{ color: #999; font-style: italic; }}
  </style>
</head>
<body>
  <h1>antibiotic-rule-fleet · 本地 dashboard</h1>
  <div class="meta">
    hospital_id = <code>{hospital_id}</code> ·
    cache_count = <code>{cache_count}</code> ·
    queue_total = <code>{queue_total}</code> ·
    queue_pending = <code>{queue_pending}</code>
  </div>

  <h2 style="font-size:14px;">当前生效规则包</h2>
  {current_rule_html}

  <h2 style="font-size:14px;">离线队列分布（按类型）</h2>
  <table>
    <thead>
      <tr><th>type</th><th>count</th></tr>
    </thead>
    <tbody>
      {queue_rows}
    </tbody>
  </table>

  <p class="meta">
    本页仅供药剂科 / 信息科本地巡检使用。所有 patient_id / order_id 均为脱敏占位。
  </p>
</body>
</html>
"""


def _render_current_rule_html(rule: Optional[Dict[str, Any]]) -> str:
    if not rule:
        return '<p class="empty">当前未安装规则包</p>'
    rows = [
        ("package_id", str(rule.get("package_id", ""))),
        ("version", str(rule.get("version", ""))),
        ("state", str(rule.get("state", ""))),
        ("ddd_table_version", str(rule.get("ddd_table_version", ""))),
        ("package_hash_sm3 (前 16)", str(rule.get("package_hash_sm3", ""))[:16]),
        ("installed_at", str(rule.get("installed_at", ""))),
        ("pharmacy_signer_id", str(rule.get("pharmacy_signer_id", ""))),
        ("medical_signer_id", str(rule.get("medical_signer_id", ""))),
        ("audit_hash (前 16)", str(rule.get("audit_hash", ""))[:16]),
    ]
    trs = "\n".join(
        f"<tr><th>{k}</th><td><code>{v}</code></td></tr>" for k, v in rows
    )
    return f"<table><tbody>{trs}</tbody></table>"


def _render_queue_rows(by_type: Mapping[str, int]) -> str:
    if not by_type:
        return '<tr><td colspan="2" class="empty">队列为空</td></tr>'
    return "\n".join(
        f"<tr><td><code>{k}</code></td><td>{v}</td></tr>"
        for k, v in sorted(by_type.items())
    )


def render_html(snapshot: LocalDashboardSnapshot) -> str:
    return _HTML_TEMPLATE.format(
        hospital_id=snapshot.hospital_id,
        cache_count=snapshot.cache_count,
        queue_total=snapshot.queue_total,
        queue_pending=snapshot.queue_pending,
        current_rule_html=_render_current_rule_html(snapshot.current_rule),
        queue_rows=_render_queue_rows(snapshot.queue_by_type),
    )


# ---------------------------------------------------------------------------
# Flask app 工厂
# ---------------------------------------------------------------------------


def _check_bearer(
    expected_token: Optional[str], auth_header: Optional[str]
) -> bool:
    """Bearer token 校验（占位：仅恒等比对，禁启用作强安全）。"""
    if not expected_token:
        return True
    if not auth_header:
        return False
    if not auth_header.lower().startswith("bearer "):
        return False
    presented = auth_header.split(None, 1)[1].strip() if auth_header else ""
    return hmac.compare_digest(presented, expected_token)


def create_app(
    *,
    hospital_id: str = "<EXAMPLE_HOSPITAL_ID>",
    cache: Any = None,
    queue: Any = None,
    cursor_ts_provider: Optional[Any] = None,
    bearer_token: Optional[str] = None,
    client_ip_allowlist: Optional[list[str]] = None,
) -> Flask:
    """创建 Flask app（便于测试用 test_client）。"""
    app = Flask(__name__)
    app.config["JSON_AS_ASCII"] = False

    def _client_allowed() -> bool:
        if not client_ip_allowlist:
            return True
        return (request.remote_addr or "") in client_ip_allowlist

    def _snapshot() -> LocalDashboardSnapshot:
        cur_ts: Optional[str] = None
        if cursor_ts_provider is not None:
            try:
                cur_ts = cursor_ts_provider()
            except Exception:  # noqa: BLE001
                cur_ts = None
        return collect_snapshot(
            hospital_id=hospital_id,
            cache=cache,
            queue=queue,
            cursor_ts=cur_ts,
        )

    @app.get("/healthz")
    def healthz() -> Response:
        if not _client_allowed():
            return Response("forbidden", status=HTTPStatus.FORBIDDEN)
        return jsonify({"ok": True, "hospital_id": hospital_id})

    @app.get("/api/status")
    def api_status() -> Response:
        if not _check_bearer(bearer_token, request.headers.get("Authorization")):
            return Response("unauthorized", status=HTTPStatus.UNAUTHORIZED)
        if not _client_allowed():
            return Response("forbidden", status=HTTPStatus.FORBIDDEN)
        return jsonify(_snapshot().as_dict())

    @app.get("/")
    def index() -> Response:
        if not _check_bearer(bearer_token, request.headers.get("Authorization")):
            return Response("unauthorized", status=HTTPStatus.UNAUTHORIZED)
        if not _client_allowed():
            return Response("forbidden", status=HTTPStatus.FORBIDDEN)
        html = render_html(_snapshot())
        return Response(html, mimetype="text/html; charset=utf-8")

    return app


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def _default_paths(hospital_id: str) -> tuple[Path, Path]:
    base = Path(os.environ.get("ARF_DATA_DIR", "./data"))
    cache_db = base / "cache" / hospital_id / f"{hospital_id}.sqlite"
    queue_db = base / "queue" / hospital_id / f"{hospital_id}.sqlite"
    return cache_db, queue_db


def main() -> int:  # pragma: no cover - 真实运行入口
    """`python -m antibiotic_rule_fleet_agent.local_dashboard` 启动入口。"""
    import argparse

    from .cache import RulePackageCache
    from .offline_queue import OfflineQueue

    p = argparse.ArgumentParser(
        prog="antibiotic-rule-fleet local-dashboard",
        description="本地 dashboard（药剂科可见极简 Web）",
    )
    p.add_argument(
        "--hospital-id",
        default=os.environ.get("ARF_HOSPITAL_ID", "<EXAMPLE_HOSPITAL_ID>"),
    )
    p.add_argument(
        "--cache-dir",
        default=os.environ.get("ARF_CACHE_DIR", "./data"),
    )
    p.add_argument(
        "--queue-dir",
        default=os.environ.get("ARF_QUEUE_DIR", "./data"),
    )
    p.add_argument(
        "--bind",
        default=os.environ.get("ARF_DASHBOARD_BIND", "127.0.0.1"),
    )
    p.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("ARF_DASHBOARD_PORT", "8765")),
    )
    p.add_argument(
        "--bearer-token",
        default=os.environ.get("ARF_DASHBOARD_TOKEN", None),
        help="Bearer token（占位；生产应改为内网隔离）",
    )
    p.add_argument(
        "--log-level",
        default=os.environ.get("ARF_LOG_LEVEL", "INFO"),
    )
    args = p.parse_args()

    logging.basicConfig(
        level=getattr(logging, str(args.log_level).upper(), logging.INFO),
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )

    cache_path = (
        Path(args.cache_dir) / "cache" / args.hospital_id
        / f"{args.hospital_id}.sqlite"
    )
    queue_path = (
        Path(args.queue_dir) / "queue" / args.hospital_id
        / f"{args.hospital_id}.sqlite"
    )
    cache = RulePackageCache(hospital_id=args.hospital_id, db_path=cache_path)
    queue = OfflineQueue(hospital_id=args.hospital_id, db_path=queue_path)

    app = create_app(
        hospital_id=args.hospital_id,
        cache=cache,
        queue=queue,
        bearer_token=args.bearer_token,
    )
    logger.info(
        "local dashboard 启动 hospital_id=%s bind=%s:%d",
        args.hospital_id,
        args.bind,
        args.port,
    )
    app.run(host=args.bind, port=int(args.port), debug=False, use_reloader=False)
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
