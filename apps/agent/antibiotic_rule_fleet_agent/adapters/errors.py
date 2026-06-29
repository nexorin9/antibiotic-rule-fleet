"""Adapter 层错误类型。

- AdapterConfigError：配置缺失 / 字段不合法（启动期就应被发现）。
- AdapterFetchError：拉取阶段失败（连接 / 超时 / IO），与 AdapterParseError 区分。
- AdapterParseError：解析阶段失败（字段缺失 / 编码异常），可携带 segment 定位。
"""
from __future__ import annotations

from typing import Optional


class AdapterConfigError(Exception):
    """Adapter 启动配置错误。"""

    def __init__(self, message: str, *, adapter_type: Optional[str] = None) -> None:
        super().__init__(message)
        self.adapter_type = adapter_type


class AdapterFetchError(Exception):
    """拉取阶段失败（网络 / IO / 协议层），与解析失败分离便于重试与告警分流。"""

    def __init__(
        self,
        message: str,
        *,
        adapter_type: Optional[str] = None,
        retriable: bool = True,
        cause: Optional[BaseException] = None,
    ) -> None:
        super().__init__(message)
        self.adapter_type = adapter_type
        self.retriable = retriable
        self.__cause__ = cause


class AdapterParseError(Exception):
    """解析阶段失败（缺字段 / 编码异常 / 协议段缺失），可携带段定位便于 DLQ 留痕。"""

    def __init__(
        self,
        message: str,
        *,
        adapter_type: Optional[str] = None,
        segment: Optional[str] = None,
        field: Optional[str] = None,
        cause: Optional[BaseException] = None,
    ) -> None:
        super().__init__(message)
        self.adapter_type = adapter_type
        self.segment = segment
        self.field = field
        self.__cause__ = cause


class FHIRParseError(AdapterParseError):
    """FHIR R4 解析失败：携带 OperationOutcome Issue severity / code / diagnostics。

    FHIR 规范（http://hl7.org/fhir/valueset-issue-severity.html）定义
    fatal | error | warning | information | success 五级；本 Adapter 仅产生
    fatal / error / warning 三级，便于 DLQ 区分处理。
    """

    VALID_SEVERITIES: tuple = ("fatal", "error", "warning")

    def __init__(
        self,
        message: str,
        *,
        adapter_type: Optional[str] = None,
        field: Optional[str] = None,
        issue_code: Optional[str] = None,
        issue_severity: str = "error",
        diagnostics: Optional[str] = None,
        cause: Optional[BaseException] = None,
    ) -> None:
        super().__init__(
            message,
            adapter_type=adapter_type,
            field=field,
            cause=cause,
        )
        if issue_severity not in self.VALID_SEVERITIES:
            issue_severity = "error"
        self.issue_code = issue_code or "invalid"
        self.issue_severity = issue_severity
        self.diagnostics = diagnostics or message

    def as_issue(self) -> dict:
        """序列化为 FHIR OperationOutcome.issue 字典（便于 DLQ 留痕）。"""
        return {
            "severity": self.issue_severity,
            "code": self.issue_code,
            "diagnostics": self.diagnostics,
            "details": {"text": self.diagnostics},
            "expression": [self.field] if self.field else [],
        }