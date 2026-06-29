"""Adapter 字段映射版本化（Task #23 · M3）。

每个 Adapter 关联一份字段映射配置（HL7 v2 → `field_map.yaml`、FHIR R4 → `field_map.json`、
SQL 视图 → `field_map.json`）。字段映射版本采用 SemVer（major.minor.patch），与
中心下发的 `RulePackage.field_map_version` 对比，规则如下：

- major 不兼容（pkg.major > agent.major）→ 阻塞安装 + 自动化工单
- minor 落后（pkg.minor > agent.minor）→ 告警但不阻塞
- patch 落后或相等 → 通过
- pkg 落后（agent > pkg）→ 通过（agent 已具备新字段能力，pkg 只是较旧）

暴露：
- ``FieldMapVersion`` 数据类（major / minor / patch / raw）
- ``parse_semver(s)`` 解析 SemVer
- ``compare(v1, v2)`` 返回 -1 / 0 / 1
- ``load_agent_field_map_versions(adapters_root)`` 扫描所有 adapter 目录
- ``bump_field_map(adapter_dir, target_version, changelog)`` 自动同步字段映射
- ``AgentFieldMapRegistry`` 运行时缓存 + ``get_field_map_version(adapter_type)``
"""
from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

logger = logging.getLogger(__name__)

SEMVER_RE = re.compile(
    r"^(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)$"
)


class FieldMapVersionError(ValueError):
    """字段映射版本号解析或迁移错误。"""


@dataclass(frozen=True)
class FieldMapVersion:
    """SemVer 字段映射版本号。"""

    major: int
    minor: int
    patch: int

    def __str__(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}"

    @property
    def raw(self) -> str:
        return str(self)

    @classmethod
    def parse(cls, raw: str) -> "FieldMapVersion":
        if raw is None:
            raise FieldMapVersionError("version is None")
        s = str(raw).strip().lstrip("v")
        m = SEMVER_RE.match(s)
        if not m:
            raise FieldMapVersionError(f"非法 SemVer：{raw!r}")
        return cls(
            major=int(m.group("major")),
            minor=int(m.group("minor")),
            patch=int(m.group("patch")),
        )

    @classmethod
    def try_parse(cls, raw: Optional[str]) -> Optional["FieldMapVersion"]:
        if raw is None:
            return None
        try:
            return cls.parse(raw)
        except FieldMapVersionError:
            return None

    def to_dict(self) -> Dict[str, int]:
        return {"major": self.major, "minor": self.minor, "patch": self.patch}


def parse_semver(raw: str) -> FieldMapVersion:
    """便捷解析 SemVer；非法时抛 ``FieldMapVersionError``。"""
    return FieldMapVersion.parse(raw)


def compare(v1: FieldMapVersion, v2: FieldMapVersion) -> int:
    """返回 -1 / 0 / 1（v1 < v2 → -1；v1 > v2 → 1；相等 → 0）。"""
    a = (v1.major, v1.minor, v1.patch)
    b = (v2.major, v2.minor, v2.patch)
    return (a > b) - (a < b)


@dataclass(frozen=True)
class AgentFieldMapInfo:
    """单个 Adapter 的字段映射版本信息。"""

    adapter_type: str
    config_path: Path
    version: FieldMapVersion
    schema_version: Optional[str] = None
    description: Optional[str] = None

    def to_dict(self) -> Dict[str, object]:
        return {
            "adapter_type": self.adapter_type,
            "config_path": str(self.config_path),
            "version": str(self.version),
            "schema_version": self.schema_version,
            "description": self.description,
        }


@dataclass
class AgentFieldMapRegistry:
    """运行期缓存的字段映射版本表。"""

    entries: Dict[str, AgentFieldMapInfo] = field(default_factory=dict)

    def register(self, info: AgentFieldMapInfo) -> None:
        self.entries[info.adapter_type] = info

    def get_field_map_version(self, adapter_type: str) -> Optional[FieldMapVersion]:
        info = self.entries.get(adapter_type)
        return info.version if info else None

    def get_info(self, adapter_type: str) -> Optional[AgentFieldMapInfo]:
        return self.entries.get(adapter_type)

    def list_adapter_types(self) -> List[str]:
        return sorted(self.entries.keys())


# ---------------------------------------------------------------------------
# 加载与扫描
# ---------------------------------------------------------------------------

def _read_yaml_version(path: Path) -> Tuple[Optional[str], Optional[str]]:
    """极简 YAML 解析（仅支持 `key: value` 单行 + `version` 与 `schema_version`）。

    为避免引入 PyYAML 依赖，agent 端仅取两个标量字段；其余配置由具体 Adapter
    加载器负责解析（HL7 v2 用 PyYAML，FHIR/SQL 用 json）。
    """
    version: Optional[str] = None
    schema_version: Optional[str] = None
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None, None
    for raw_line in text.splitlines():
        line = raw_line.split("#", 1)[0].rstrip()
        if not line:
            continue
        if ":" not in line:
            continue
        key, _, value = line.partition(":")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key == "version" and version is None:
            version = value
        elif key == "schema_version" and schema_version is None:
            schema_version = value
        elif key == "adapter_field_map_version" and version is None:
            version = value
        if version and schema_version:
            break
    return version, schema_version


def _read_json_version(path: Path) -> Tuple[Optional[str], Optional[str]]:
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None, None
    if not isinstance(data, dict):
        return None, None
    version = data.get("adapter_field_map_version") or data.get("version")
    schema_version = data.get("schema_version")
    return (
        str(version) if version is not None else None,
        str(schema_version) if schema_version is not None else None,
    )


def _load_one(
    adapter_type: str, config_path: Path
) -> Optional[AgentFieldMapInfo]:
    if not config_path.is_file():
        return None
    if config_path.suffix in (".yaml", ".yml"):
        version_raw, schema_version = _read_yaml_version(config_path)
    else:
        version_raw, schema_version = _read_json_version(config_path)
    version = FieldMapVersion.try_parse(version_raw)
    if version is None:
        logger.warning(
            "Adapter %s 字段映射版本缺失或非法（%s）：%r",
            adapter_type,
            config_path,
            version_raw,
        )
        return None
    return AgentFieldMapInfo(
        adapter_type=adapter_type,
        config_path=config_path,
        version=version,
        schema_version=schema_version,
    )


_DEFAULT_CONFIG_FILES: Dict[str, str] = {
    "hl7_v2": "field_map.yaml",
    "fhir_r4": "field_map.json",
    "sql_view": "field_map.json",
    "mock_his": "field_map.json",
}


def load_agent_field_map_versions(
    adapters_root: Path,
    config_files: Optional[Dict[str, str]] = None,
) -> AgentFieldMapRegistry:
    """扫描 ``adapters_root`` 下每个 Adapter 子目录的字段映射配置，构建注册表。

    仅在子目录内找到 ``field_map.yaml`` / ``field_map.json`` 时才注册；
    缺失或非法版本会被记 warn 并跳过。
    """
    cfg = config_files or _DEFAULT_CONFIG_FILES
    registry = AgentFieldMapRegistry()
    if not adapters_root.exists() or not adapters_root.is_dir():
        logger.warning("adapters_root 不存在或非目录：%s", adapters_root)
        return registry
    for adapter_type, filename in cfg.items():
        sub = adapters_root / adapter_type
        if not sub.is_dir():
            sub = adapters_root  # fallback：扁平布局
        config_path = sub / filename
        info = _load_one(adapter_type, config_path)
        if info is not None:
            registry.register(info)
    return registry


# ---------------------------------------------------------------------------
# Auto-bump + changelog
# ---------------------------------------------------------------------------

@dataclass
class BumpResult:
    """``bump_field_map`` 的执行结果。"""

    adapter_type: str
    config_path: Path
    prev_version: FieldMapVersion
    new_version: FieldMapVersion
    changelog_path: Path
    changelog_entries: List[str]
    bumped: bool

    def to_dict(self) -> Dict[str, object]:
        return {
            "adapter_type": self.adapter_type,
            "config_path": str(self.config_path),
            "prev_version": str(self.prev_version),
            "new_version": str(self.new_version),
            "changelog_path": str(self.changelog_path),
            "changelog_entries": list(self.changelog_entries),
            "bumped": self.bumped,
        }


def _bump_version(
    current: FieldMapVersion, target: FieldMapVersion, scope: str
) -> FieldMapVersion:
    """根据 scope 计算目标版本（major/minor/patch）。"""
    if scope == "major":
        return FieldMapVersion(target.major, 0, 0)
    if scope == "minor":
        return FieldMapVersion(target.major, target.minor, 0)
    if scope == "patch":
        return FieldMapVersion(
            target.major, target.minor, target.patch
        )
    raise FieldMapVersionError(f"非法 bump scope：{scope!r}")


def _write_yaml_version(path: Path, new_version: FieldMapVersion) -> None:
    """改写 YAML 文件的 ``version`` 与 ``adapter_field_map_version`` 行。"""
    if not path.is_file():
        path.write_text(
            f"version: \"{new_version}\"\n"
            f"adapter_field_map_version: \"{new_version}\"\n",
            encoding="utf-8",
        )
        return
    out_lines: List[str] = []
    keys_done = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.lstrip().startswith("version:") or line.lstrip().startswith(
            "adapter_field_map_version:"
        ):
            key = line.split(":", 1)[0].strip()
            indent = line[: len(line) - len(line.lstrip())]
            if key in keys_done:
                continue
            keys_done.add(key)
            out_lines.append(f"{indent}{key}: \"{new_version}\"")
        else:
            out_lines.append(line)
    if "version" not in keys_done:
        out_lines.append(f"version: \"{new_version}\"")
    if "adapter_field_map_version" not in keys_done:
        out_lines.append(f"adapter_field_map_version: \"{new_version}\"")
    path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")


def _write_json_version(path: Path, new_version: FieldMapVersion) -> None:
    if not path.is_file():
        path.write_text(
            json.dumps(
                {
                    "adapter_field_map_version": str(new_version),
                    "schema_version": "1.0.0",
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        return
    with path.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        data = {}
    data["adapter_field_map_version"] = str(new_version)
    with path.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")


def bump_field_map(
    adapter_dir: Path,
    target_version: FieldMapVersion,
    *,
    config_filename: str = "field_map.yaml",
    changelog_lines: Optional[Iterable[str]] = None,
    actor: str = "agent",
) -> BumpResult:
    """Auto-bump：把 ``adapter_dir/config_filename`` 的版本同步到 ``target_version``。

    生成 ``CHANGELOG.md``（若已存在则追加），记录 actor / 时间 / 版本变更摘要。
    当目标版本与当前版本一致时返回 ``bumped=False``，不改写任何文件。
    """
    config_path = adapter_dir / config_filename
    prev_version = None
    if config_path.is_file():
        if config_path.suffix in (".yaml", ".yml"):
            version_raw, _ = _read_yaml_version(config_path)
        else:
            version_raw, _ = _read_json_version(config_path)
        prev_version = FieldMapVersion.try_parse(version_raw) or FieldMapVersion(
            0, 0, 0
        )
    else:
        prev_version = FieldMapVersion(0, 0, 0)

    if compare(prev_version, target_version) == 0:
        # 已对齐：不改写文件、不生成 changelog
        return BumpResult(
            adapter_type=adapter_dir.name,
            config_path=config_path,
            prev_version=prev_version,
            new_version=target_version,
            changelog_path=adapter_dir / "CHANGELOG.md",
            changelog_entries=[],
            bumped=False,
        )

    # 选择 scope：以最大不一致维度为准
    if target_version.major != prev_version.major:
        scope = "major"
    elif target_version.minor != prev_version.minor:
        scope = "minor"
    else:
        scope = "patch"
    new_version = _bump_version(prev_version, target_version, scope)

    # 写入版本
    if config_path.suffix in (".yaml", ".yml"):
        _write_yaml_version(config_path, new_version)
    else:
        _write_json_version(config_path, new_version)

    # 生成 / 追加 changelog
    changelog_path = adapter_dir / "CHANGELOG.md"
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines = list(changelog_lines or [])
    block_lines = [
        f"## {new_version} ({ts})",
        "",
        f"- actor: {actor}",
        f"- scope: {scope}",
        f"- prev_version: {prev_version}",
        f"- target_version: {target_version}",
    ]
    if lines:
        block_lines.append("- notes:")
        block_lines.extend(f"  - {ln}" for ln in lines)
    block = "\n".join(block_lines) + "\n\n"

    if changelog_path.is_file():
        existing = changelog_path.read_text(encoding="utf-8")
        changelog_path.write_text(existing + block, encoding="utf-8")
    else:
        header = (
            f"# Changelog · {adapter_dir.name}\n\n"
            "格式参考 Keep a Changelog；每次 auto-bump 追加一条。\n\n"
        )
        changelog_path.write_text(header + block, encoding="utf-8")

    return BumpResult(
        adapter_type=adapter_dir.name,
        config_path=config_path,
        prev_version=prev_version,
        new_version=new_version,
        changelog_path=changelog_path,
        changelog_entries=lines,
        bumped=True,
    )


__all__ = [
    "FieldMapVersion",
    "FieldMapVersionError",
    "AgentFieldMapInfo",
    "AgentFieldMapRegistry",
    "BumpResult",
    "parse_semver",
    "compare",
    "load_agent_field_map_versions",
    "bump_field_map",
]