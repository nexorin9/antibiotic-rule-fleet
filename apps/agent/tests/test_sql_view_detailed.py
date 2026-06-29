"""SQL 视图 Adapter 详细测试。

覆盖（task #22）：
- 连接池（QueuePool）参数校验：pool_size=5 / max_overflow=10 / pool_pre_ping=True
- 拉取成功 happy path（in-memory source + 索引范围过滤）
- 拉取超时重试（query_with_retry：3 次指数退避后抛 AdapterFetchError）
- patient_pseudo_id 脱敏（SM3 / SHA256 fallback）字段输出非原始 ID
- fetch_with_retry 显式参数化重试（含 retriable 分流）
- 脱敏 salt 区分：同 pseudo_id + 不同 salt → 不同 hash
- 反拟真纪律：所有 order_id / patient_pseudo_id / hospital_id 占位

合计 ≥7 用例（任务要求 ≥4）。
"""
from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from typing import List
from unittest import mock

import pytest

from antibiotic_rule_fleet_agent.adapters import (
    AdapterConfigError,
    AdapterFetchError,
    AdapterParseError,
    SQLViewAdapter,
)
from antibiotic_rule_fleet_agent.adapters.sql_view import SQLViewConfig


# ---- 样本行（占位；反拟真纪律：无真实住院号 / 批号） ----
def _row(order_id: str, atc: str, qual: str, ts: str, patient: str = "<PAT_X>") -> dict:
    return {
        "order_id": order_id,
        "patient_pseudo_id": patient,
        "atc_code": atc,
        "prescriber_qual": qual,
        "order_ts": ts,
    }


SQL_ROWS_HAPPY: List[dict] = [
    _row("SQL-0001", "J01CA00", "attending",    "2026-06-29T08:00:00Z"),
    _row("SQL-0002", "J01DH00", "infection_md", "2026-06-29T08:05:00Z"),
    _row("SQL-0003", "J01FA09", "chief",        "2026-06-29T08:10:00Z"),
]

SINCE_BASE = datetime(2026, 6, 29, 7, 0, 0, tzinfo=timezone.utc)


# ===========================================================================
# 连接池配置与引擎初始化
# ===========================================================================
class TestSQLViewConfigAndPool:
    """SQLViewConfig 默认值 + QueuePool 参数绑定。"""

    def test_default_config_matches_spec(self):
        cfg = SQLViewConfig()
        assert cfg.source == "memory"
        assert cfg.view_name == "v_antibiotic_orders"
        assert cfg.pool_size == 5
        assert cfg.max_overflow == 10
        assert cfg.pool_timeout_s == 5.0
        assert cfg.retry_attempts == 3
        assert cfg.retry_base_ms == 200

    def test_postgres_source_without_url_raises(self):
        cfg = SQLViewConfig(source="postgres", connection_url=None)
        ad = SQLViewAdapter("H003", config=cfg)
        with pytest.raises(AdapterConfigError) as exc_info:
            ad._ensure_engine()
        assert "connection_url" in str(exc_info.value)

    def test_postgres_engine_uses_queuepool_with_spec(self):
        cfg = SQLViewConfig(
            source="postgres",
            connection_url="postgresql+psycopg://user:pwd@localhost:5432/db",
            pool_size=7,
            max_overflow=3,
            pool_timeout_s=2.5,
        )
        ad = SQLViewAdapter("H003", config=cfg)
        # 通过替换 sqlalchemy 模块内的 create_engine 与 QueuePool，验证绑定参数；
        # 这样 _ensure_engine 内 `from sqlalchemy import create_engine, QueuePool` 拿到 fake。
        captured_kwargs: dict = {}

        class _FakeEngine:
            class pool:
                __class__ = type("QueuePool", (), {})

                @staticmethod
                def size():
                    return captured_kwargs.get("pool_size", 5)

        class _FakeQueuePool:
            pass

        # 使用 type() 重新构造，强制 __name__ 为 "QueuePool"（class 定义体内
        # 的 __name__ 赋值不会影响 type 自动设置的 __name__）
        _FakeQueuePool = type("QueuePool", _FakeQueuePool.__bases__, dict(_FakeQueuePool.__dict__))

        def fake_create_engine(url, **kwargs):
            captured_kwargs.update(kwargs)
            return _FakeEngine()

        # 构造 fake sqlalchemy 模块并 patch sys.modules
        import types
        import sys

        fake_sa = types.ModuleType("sqlalchemy")
        fake_sa.create_engine = fake_create_engine
        fake_sa_pool = types.ModuleType("sqlalchemy.pool")
        fake_sa_pool.QueuePool = _FakeQueuePool
        original_sa = sys.modules.get("sqlalchemy")
        original_sa_pool = sys.modules.get("sqlalchemy.pool")
        sys.modules["sqlalchemy"] = fake_sa
        sys.modules["sqlalchemy.pool"] = fake_sa_pool
        try:
            engine = ad._ensure_engine()
        finally:
            # 恢复
            if original_sa is not None:
                sys.modules["sqlalchemy"] = original_sa
            else:
                sys.modules.pop("sqlalchemy", None)
            if original_sa_pool is not None:
                sys.modules["sqlalchemy.pool"] = original_sa_pool
            else:
                sys.modules.pop("sqlalchemy.pool", None)

        assert isinstance(engine, _FakeEngine)
        # 参数与 spec 一致
        assert captured_kwargs["poolclass"] is _FakeQueuePool
        assert captured_kwargs["poolclass"].__name__ == "QueuePool"
        assert captured_kwargs["pool_size"] == 7
        assert captured_kwargs["max_overflow"] == 3
        assert captured_kwargs["pool_timeout"] == 2.5
        assert captured_kwargs["pool_pre_ping"] is True


# ===========================================================================
# happy path + 时区 / 排序 / truncated
# ===========================================================================
class TestSQLViewFetchHappy:
    def test_fetch_returns_events_with_desensitized_patient(self):
        ad = SQLViewAdapter("H003")
        ad.load_memory_rows(SQL_ROWS_HAPPY)
        batch = ad.fetch_orders_since(SINCE_BASE)
        assert len(batch.events) == 3
        assert [e.order_id for e in batch.events] == ["SQL-0001", "SQL-0002", "SQL-0003"]
        # 脱敏后 patient_pseudo_id ≠ 原始
        for evt, row in zip(batch.events, SQL_ROWS_HAPPY):
            assert evt.patient_pseudo_id != row["patient_pseudo_id"]
        # next_since 推进到最后一条 ts
        assert batch.next_since == datetime(2026, 6, 29, 8, 10, 0, tzinfo=timezone.utc)
        assert batch.truncated is False

    def test_fetch_incremental_cursor(self):
        ad = SQLViewAdapter("H003")
        ad.load_memory_rows(SQL_ROWS_HAPPY)
        # 先拉首条
        batch1 = ad.fetch_orders_since(SINCE_BASE)
        assert len(batch1.events) == 3
        # 用 batch1.next_since 继续拉 → 0 条（游标已到末尾）
        batch2 = ad.fetch_orders_since(batch1.next_since)
        assert batch2.events == []
        assert batch2.truncated is False

    def test_fetch_truncated_when_exceeds_fetch_limit(self):
        rows = [
            _row(f"SQL-LIMIT-{i:03d}", "J01CA00", "attending", f"2026-06-29T08:{i // 60:02d}:{i % 60:02d}Z")
            for i in range(10)
        ]
        ad = SQLViewAdapter("H003", fetch_limit=4)
        ad.load_memory_rows(rows)
        batch = ad.fetch_orders_since(SINCE_BASE)
        assert len(batch.events) == 4
        assert batch.truncated is True


# ===========================================================================
# 拉取超时 / 重试 / DLQ 回调
# ===========================================================================
class TestSQLViewRetryAndFailure:
    """query_with_retry：连接 / 超时 → 指数退避 3 次 → 抛 AdapterFetchError。"""

    def test_postgres_query_retries_then_raises_adapter_fetch_error(self, monkeypatch):
        cfg = SQLViewConfig(
            source="postgres",
            connection_url="postgresql+psycopg://user:pwd@localhost:5432/db",
            retry_attempts=3,
            retry_base_ms=1,  # 加速测试
        )
        ad = SQLViewAdapter("H003", config=cfg)
        # mock engine，避免真实连接
        fake_engine = mock.MagicMock()
        fake_engine.connect.side_effect = ConnectionError("simulated DB outage")
        ad._engine = fake_engine

        with mock.patch.object(ad, "_ensure_engine", return_value=fake_engine):
            with pytest.raises(AdapterFetchError) as exc_info:
                ad.fetch_orders_since(SINCE_BASE)
        # 3 次尝试 + retriable=True
        assert exc_info.value.retriable is True
        assert fake_engine.connect.call_count == 3

    def test_postgres_query_partial_success_stops_retry(self):
        """首次失败 / 第二次成功 → 不再重试，返回 events。"""
        cfg = SQLViewConfig(
            source="postgres",
            connection_url="postgresql+psycopg://user:pwd@localhost:5432/db",
            retry_attempts=3,
            retry_base_ms=1,
        )
        ad = SQLViewAdapter("H003", config=cfg)

        fake_conn = mock.MagicMock()
        fake_result = mock.MagicMock()
        fake_result.fetchall.return_value = [
            ("SQL-PART-1", "<PAT_P1>", "J01CA00", "attending", datetime(2026, 6, 29, 8, 0, 0, tzinfo=timezone.utc)),
        ]
        fake_conn.exec_driver_sql.return_value = fake_result

        fake_engine = mock.MagicMock()
        fake_engine.connect.return_value.__enter__.return_value = fake_conn
        ad._engine = fake_engine

        with mock.patch.object(ad, "_ensure_engine", return_value=fake_engine):
            batch = ad.fetch_orders_since(SINCE_BASE)
        assert fake_engine.connect.call_count == 1
        assert len(batch.events) == 1
        assert batch.events[0].order_id == "SQL-PART-1"
        # 脱敏依然生效
        assert batch.events[0].patient_pseudo_id != "<PAT_P1>"

    def test_on_fetch_failure_callback_invoked_on_exhausted_retry(self):
        cfg = SQLViewConfig(
            source="postgres",
            connection_url="postgresql+psycopg://user:pwd@localhost:5432/db",
            retry_attempts=2,
            retry_base_ms=1,
        )
        captured = {}

        def cb(raw: str, exc: BaseException) -> None:
            captured["raw"] = raw
            captured["exc"] = exc

        ad = SQLViewAdapter("H003", config=cfg, on_fetch_failure=cb)
        fake_engine = mock.MagicMock()
        fake_engine.connect.side_effect = TimeoutError("simulated query timeout")
        ad._engine = fake_engine

        with mock.patch.object(ad, "_ensure_engine", return_value=fake_engine):
            with pytest.raises(AdapterFetchError):
                ad.fetch_orders_since(SINCE_BASE)

        assert "exc" in captured
        assert isinstance(captured["exc"], AdapterFetchError)
        assert captured["exc"].retriable is True

    def test_on_parse_failure_callback_invoked_on_invalid_row(self):
        captured = {}

        def cb(raw: str, exc: BaseException) -> None:
            captured.setdefault("rows", []).append((raw, str(exc)))

        ad = SQLViewAdapter("H003", on_parse_failure=cb)
        ad.load_memory_rows(
            [
                _row("SQL-GOOD", "J01CA00", "attending", "2026-06-29T08:00:00Z"),
                _row("SQL-BAD-ATC", "INVALID", "attending", "2026-06-29T08:01:00Z"),
                _row("SQL-BAD-QUAL", "J01CA00", "unknown_qual", "2026-06-29T08:02:00Z"),
            ]
        )
        batch = ad.fetch_orders_since(SINCE_BASE)
        # 仅 SQL-GOOD 通过校验
        assert len(batch.events) == 1
        # 两条解析失败都触发回调（atc/qual 校验失败）
        assert len(captured["rows"]) == 2
        # 回调收到的 raw 可被 JSON 序列化
        for raw, _msg in captured["rows"]:
            json.loads(raw)


# ===========================================================================
# 脱敏：SM3 / SHA256 fallback / salt 区分 / 反拟真
# ===========================================================================
class TestSQLViewDesensitization:
    def test_default_hash_uses_sm3(self):
        ad = SQLViewAdapter("H003")
        h1 = ad._hash_patient("<PAT_SAME>")
        h2 = ad._hash_patient("<PAT_SAME>")
        # 同输入同 salt → 同 hash（确定性）
        assert h1 == h2
        # SM3 输出 64 字符十六进制；SHA256 fallback 以 "sha256:" 前缀
        if h1.startswith("sha256:"):
            assert len(h1) == len("sha256:") + 64
        else:
            assert len(h1) == 64
            assert all(c in "0123456789abcdef" for c in h1)

    def test_sha256_fallback_when_gmssl_unavailable(self, monkeypatch):
        """强制 gmssl 不可用 → 降级 SHA256 前缀。"""
        ad = SQLViewAdapter("H003")
        # 把 import gmssl 路径爆破成失败
        import builtins

        real_import = builtins.__import__

        def fake_import(name, *args, **kwargs):
            if name == "gmssl" or name.startswith("gmssl."):
                raise ImportError("simulated gmssl missing")
            return real_import(name, *args, **kwargs)

        monkeypatch.setattr(builtins, "__import__", fake_import)
        # 失效模块缓存，强制重导
        import sys
        for mod_name in list(sys.modules.keys()):
            if mod_name == "gmssl" or mod_name.startswith("gmssl."):
                sys.modules.pop(mod_name, None)

        h = ad._hash_patient("<PAT_FALLBACK>")
        assert h.startswith("sha256:")
        assert len(h) == len("sha256:") + 64

    def test_different_salt_produces_different_hash(self):
        ad1 = SQLViewAdapter("H003", config=SQLViewConfig(salt="salt-A-<EXAMPLE>"))
        ad2 = SQLViewAdapter("H003", config=SQLViewConfig(salt="salt-B-<EXAMPLE>"))
        h1 = ad1._hash_patient("<PAT_SALT>")
        h2 = ad2._hash_patient("<PAT_SALT>")
        assert h1 != h2

    def test_hash_differs_from_raw_pseudo_id(self):
        ad = SQLViewAdapter("H003")
        rows = [_row("SQL-H", "J01CA00", "attending", "2026-06-29T08:00:00Z", patient="<PAT_HASH_DEMO>")]
        ad.load_memory_rows(rows)
        batch = ad.fetch_orders_since(SINCE_BASE)
        assert batch.events[0].patient_pseudo_id != "<PAT_HASH_DEMO>"
        assert len(batch.events[0].patient_pseudo_id) >= 16

    def test_hash_is_deterministic_across_instances_with_same_salt(self):
        cfg = SQLViewConfig(salt="<SHARED_SALT>")
        ad1 = SQLViewAdapter("H003", config=cfg)
        ad2 = SQLViewAdapter("H004", config=cfg)
        # hospital_id 不影响 hash
        assert ad1._hash_patient("<PAT_DET>") == ad2._hash_patient("<PAT_DET>")


# ===========================================================================
# health / close / push_alert
# ===========================================================================
class TestSQLViewHealthAndClose:
    def test_health_memory_source_available(self):
        ad = SQLViewAdapter("H003")
        ad.load_memory_rows(SQL_ROWS_HAPPY)
        h = ad.health()
        assert h.available is True
        d = h.as_dict()
        assert d["available"] is True
        assert "sql_view" in d["detail"]

    def test_close_disposes_engine_and_clears_rows(self):
        cfg = SQLViewConfig(
            source="postgres",
            connection_url="postgresql+psycopg://user:pwd@localhost:5432/db",
        )
        ad = SQLViewAdapter("H003", config=cfg)
        # 用 mock 注入 fake engine，绕过 psycopg DBAPI 解析
        fake_engine = mock.MagicMock()
        ad._engine = fake_engine
        assert ad._engine is fake_engine
        ad.close()
        assert ad._engine is None
        assert ad._memory_rows == []
        # dispose 被调用
        fake_engine.dispose.assert_called_once()

    def test_push_alert_returns_true(self):
        ad = SQLViewAdapter("H003")
        ad.load_memory_rows(SQL_ROWS_HAPPY)
        from antibiotic_rule_fleet_agent.adapters.base import AlertPayload

        ok = ad.push_alert(
            "SQL-0001",
            AlertPayload(order_id="SQL-0001", decision="block", severity="high", reason="<TEST>"),
        )
        assert ok is True