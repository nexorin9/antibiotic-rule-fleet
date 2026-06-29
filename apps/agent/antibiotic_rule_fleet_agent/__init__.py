"""antibiotic_rule_fleet_agent · 边缘守护进程包.

模块结构：
  - __main__.py    守护进程入口 + signal handler + CLI（python -m ...）
  - cache.py       本地 SQLite 规则缓存 + SM2/SM3 验签安装
  - offline_queue.py  离线事件队列（install_ack / execution_event / alert）
  - watchdog.py    后台线程：网络探活 + SQLite 完整性 + 离线队列 flush
  - cli.py         argparse 子命令 (dlq list/replay/export/purge；后续扩展
                   status / rules / queue / replay / sign / export)
  - adapters/      HL7 v2 / FHIR R4 / SQL 视图 / mock_his
  - channels/      offline_export（M2 · U 盘导出）
  - heartbeat.py        周期性心跳发布器（M4 · Task #27）
  - config_sync.py      中心→agent 配置热重载（M4 · Task #27）

后续任务（id=10+）将逐步装配：
  - event_capture.py     HIS Adapter 轮询
  - interceptor.py       决策状态机 (pass / block / escalate)
  - local_dashboard.py   极简 Flask 本地 dashboard
"""

__version__ = "0.1.0"

# 顶层 re-exports 便于 `from antibiotic_rule_fleet_agent import ...`
from .cache import (  # noqa: F401
    CacheError,
    InstalledRulePackage,
    RulePackageCache,
    ROLE_MEDICAL_DIRECTOR,
    ROLE_PHARMACY_DIRECTOR,
    SignatureVerificationError,
    VerificationResult,
    canonicalize,
    sm3_hex,
    verify_signature_chain,
)
from .offline_queue import (  # noqa: F401
    ALL_EVENT_TYPES,
    DEFAULT_MAX_BATCH,
    DEFAULT_MAX_RETRIES,
    FlushResult,
    OfflineQueue,
    QueuedEvent,
    QueueError,
    STATUS_DEAD,
    STATUS_PENDING,
    TYPE_ALERT,
    TYPE_EXECUTION_EVENT,
    TYPE_INSTALL_ACK,
    SendFn,
)
from .watchdog import (  # noqa: F401
    HeartbeatHook,
    Watchdog,
    WatchdogTick,
    probe_tcp,
)
from .boot_recovery import (  # noqa: F401
    BootRecovery,
    RecoveryPullFn,
    RecoveryReport,
)
from .interceptor import (  # noqa: F401
    ALL_SEVERITIES,
    ALL_STATUSES,
    AlertResult,
    DEFAULT_MDT_RESPONSE_HOURS,
    Decision,
    MDTConsultationTicket,
    REASON_ATC_NOT_IN_CATALOG,
    REASON_INVALID_TIER,
    REASON_NO_RULE_PKG,
    REASON_QUAL_NOT_ALLOWED,
    REASON_RESTRICTED_QUAL_TOO_LOW,
    REASON_SPECIAL_NEEDS_MDT,
    REASON_WITHIN_POLICY,
    SEVERITY_HIGH,
    SEVERITY_LOW,
    SEVERITY_MED,
    STATUS_BLOCK,
    STATUS_ESCALATE,
    STATUS_PASS,
    classify_severity,
    decide,
    decide_batch,
    decide_with_mdt,
    decision_to_jsonl,
    generate_mdt_ticket,
    push_alert,
    severity_count,
    summarize,
)
from .heartbeat import (  # noqa: F401
    AGENT_ID_FILENAME,
    CONFIG_TOPIC_FMT,
    DEFAULT_DATA_ROOT,
    DEFAULT_INTERVAL_S,
    DryRunPublisher,
    HeartbeatLoop,
    HeartbeatPayload,
    HeartbeatPublisher,
    HeartbeatTick,
    HEARTBEAT_TOPIC_FMT,
)
from .config_sync import (  # noqa: F401
    AllowAllValidator,
    CONFIG_TYPE_FEATURE_FLAG,
    CONFIG_TYPE_MEMBER_HOSPITAL,
    ConfigReloadEvent,
    ConfigSync,
    ConfigSyncError,
    ConfigSyncState,
    CONFIG_TOPIC_FMT as CONFIG_SYNC_TOPIC_FMT,
    DEFAULT_HISTORY_SIZE,
    DryRunTransport,
    KNOWN_FEATURE_FLAGS,
    ReloadedConfig,
)
