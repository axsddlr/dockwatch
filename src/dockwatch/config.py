"""Configuration management for dockwatch."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from .db import ManifestStore
from .utils import parse_bool, parse_float, parse_int, parse_list, unique_ordered

_WINDOWS_DRIVE_PATH = re.compile(r"^([A-Za-z]):\\(.*)$")

CONFIG_PATH = Path.home() / ".config" / "dockwatch" / "config.toml"
DEFAULT_NOTIFY_ON = ["update"]
VALID_NOTIFY_EVENTS = {"new", "update", "health", "prune", "hook"}
VALID_PRUNE_MODES = {"dangling", "unused"}

# Shared ceiling on a single hook command's client-side deadline. The agent's
# exec endpoint bounds its timeout with this same constant (see agent/server.py),
# so a hook timeout must never exceed it — otherwise agent-managed containers
# would reject the configured value with a 422 that local containers accept.
MAX_HOOK_TIMEOUT_SECONDS = 300

_HOOKS_ENABLE_ENV = "DOCKWATCH_ENABLE_HOOKS"


def hooks_enabled() -> bool:
    """Whether lifecycle hooks are enabled (opt-in via DOCKWATCH_ENABLE_HOOKS).

    Shared by the settings route (which gates hook *configuration*) and the
    hooks engine (which gates hook *execution*), so the rule is defined in
    exactly one place rather than duplicated into two divergent copies.
    """
    return os.environ.get(_HOOKS_ENABLE_ENV, "").strip().lower() == "true"


def _clamp_hook_timeout(value: int) -> int:
    """Clamp a hook timeout to ``[1, MAX_HOOK_TIMEOUT_SECONDS]``.

    The agent exec endpoint bounds a single command's deadline at
    :data:`MAX_HOOK_TIMEOUT_SECONDS`; clamping here keeps the config-side value
    within that ceiling so a configured timeout works identically for local and
    agent-managed containers.
    """
    return max(1, min(MAX_HOOK_TIMEOUT_SECONDS, value))


@dataclass(slots=True)
class PortainerConfig:
    enabled: bool = False
    url: str = ""
    api_key: str = ""
    environments: list[str] = field(default_factory=list)
    deploy_timeout: float = 120.0


@dataclass(slots=True)
class DockhandConfig:
    enabled: bool = False
    url: str = ""
    api_token: str = ""
    environment_id: int | None = None
    deploy_timeout: float = 120.0


@dataclass(slots=True)
class AgentConfig:
    """A remote dockwatch agent exposing another host's Docker daemon.

    `name` is the unique key shown in the dashboard and used to route
    container actions back to the right agent.
    """

    name: str = ""
    url: str = ""
    token: str = ""
    enabled: bool = True


@dataclass(slots=True)
class ComposeProjectConfig:
    workdir: str = ""
    files: list[str] = field(default_factory=list)
    project_name: str = ""


@dataclass(slots=True)
class AuthConfig:
    username: str = ""
    password_hash: str = ""
    secret_key: str = ""


@dataclass(slots=True)
class TrivyConfig:
    enabled: bool = False
    binary_path: str = "trivy"
    severity: list[str] = field(default_factory=lambda: ["CRITICAL", "HIGH"])
    scanners: list[str] = field(default_factory=lambda: ["vuln"])
    timeout_seconds: int = 300
    skip_db_update: bool = False
    cache_ttl_minutes: int = 60


@dataclass(slots=True)
class HealthConfig:
    enabled: bool = False
    interval_seconds: int = 60
    auto_restart: bool = False
    restart_unhealthy_only: bool = True
    unhealthy_after_samples: int = 2
    max_restarts_per_hour: int = 3
    cooldown_seconds: int = 300
    notify_transitions: bool = True


@dataclass(slots=True)
class HookConfig:
    pre_update: list[str] = field(default_factory=list)
    post_update: list[str] = field(default_factory=list)
    pre_stop: list[str] = field(default_factory=list)
    pre_rollback: list[str] = field(default_factory=list)
    post_rollback: list[str] = field(default_factory=list)


@dataclass(slots=True)
class HookDefaultsConfig:
    timeout_seconds: int = 60
    user: str = ""
    workdir: str = ""


@dataclass(slots=True)
class PruneConfig:
    enabled: bool = False
    interval_hours: int = 24
    run_on_startup: bool = False
    mode: str = "dangling"
    keep_recent_per_repository: int = 3
    notify: bool = False


@dataclass(slots=True)
class DockwatchConfig:
    notify_only: list[str] = field(default_factory=list)
    include_tags: list[str] = field(default_factory=list)
    exclude_tags: list[str] = field(default_factory=list)
    notify_on: list[str] = field(default_factory=lambda: DEFAULT_NOTIFY_ON.copy())
    first_check_notify: bool = False
    webhook_url: str = ""
    discord_webhook: str = ""
    ntfy_url: str = ""
    schedule_interval_seconds: int = 300
    schedule_jitter_seconds: int = 30
    run_on_startup: bool = True
    max_concurrent_checks: int = 5
    update_delay_days: int = 0
    portainer: PortainerConfig = field(default_factory=PortainerConfig)
    dockhand: DockhandConfig = field(default_factory=DockhandConfig)
    agents: list[AgentConfig] = field(default_factory=list)
    compose_projects: dict[str, ComposeProjectConfig] = field(default_factory=dict)
    trivy: TrivyConfig = field(default_factory=TrivyConfig)
    auth: AuthConfig = field(default_factory=AuthConfig)
    health: HealthConfig = field(default_factory=HealthConfig)
    hooks: dict[str, HookConfig] = field(default_factory=dict)
    hook_defaults: HookDefaultsConfig = field(default_factory=HookDefaultsConfig)
    prune: PruneConfig = field(default_factory=PruneConfig)


def migrate_pinned_ignored_to_db(path: Path, store: ManifestStore) -> None:
    """One-time import of pinned/ignored from config.toml into SQLite.

    Only runs when the store has no flags yet, so it never clobbers
    changes made after an earlier migration (or a fresh SQLite-only
    install with no legacy TOML values to import).
    """
    if store.get_pinned() or store.get_ignored():
        return
    if not path.exists():
        return
    try:
        with path.open("rb") as f:
            data = tomllib.load(f)
    except (tomllib.TOMLDecodeError, OSError):
        return
    pinned = parse_list(data.get("pinned"))
    ignored = parse_list(data.get("ignored"))
    if pinned:
        store.set_pinned(pinned)
    if ignored:
        store.set_ignored(ignored)


def migrate_auth_config_to_users(config: DockwatchConfig, store: ManifestStore) -> None:
    if store.count_users() > 0:
        return
    if not config.auth.password_hash:
        return
    store.create_user(config.auth.username, config.auth.password_hash, role_name="admin")


def bootstrap_auth_from_env(config: DockwatchConfig, path: Path) -> DockwatchConfig:
    """One-time bootstrap of dashboard login credentials from environment
    variables, for first-run setup via Docker Compose's .env convention.

    Only runs when no password hash is already persisted, so config.toml
    is always the source of truth once credentials exist — editing .env
    and recreating the container later does not reset the password.
    """
    if config.auth.password_hash:
        return config
    username = os.environ.get("DOCKWATCH_USERNAME", "").strip()
    password = os.environ.get("DOCKWATCH_PASSWORD", "")
    if not username or not password:
        return config
    config.auth.username = username
    config.auth.password_hash = hash_password(password)
    save_config(config, path)
    print(f"[dockwatch] Initial credentials configured for user '{username}'.")
    return config


def _parse_notify_events(data: object) -> list[str]:
    values = [item.lower() for item in parse_list(data)]
    filtered = [item for item in values if item in VALID_NOTIFY_EVENTS]
    return filtered or DEFAULT_NOTIFY_ON.copy()


def _bool_toml(value: bool) -> str:
    return "true" if value else "false"


_PBKDF2_ITERATIONS = 600_000


def hash_password(raw: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", raw.encode("utf-8"), salt, _PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${_PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(raw: str, encoded: str) -> bool:
    try:
        scheme, iterations_str, salt_hex, digest_hex = encoded.split("$")
    except ValueError:
        return False
    if scheme != "pbkdf2_sha256":
        return False
    try:
        iterations = int(iterations_str)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
    except ValueError:
        return False
    actual = hashlib.pbkdf2_hmac("sha256", raw.encode("utf-8"), salt, iterations)
    return hmac.compare_digest(actual, expected)


def _toml_string(value: str) -> str:
    escaped = (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\b", "\\b")
        .replace("\f", "\\f")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )
    return f'"{escaped}"'


def _toml_array(values: list[str]) -> str:
    return "[" + ", ".join(_toml_string(item) for item in values) + "]"


def _to_toml(config: DockwatchConfig) -> str:
    base = (
        f"notify_only = {_toml_array(config.notify_only)}\n"
        f"include_tags = {_toml_array(config.include_tags)}\n"
        f"exclude_tags = {_toml_array(config.exclude_tags)}\n"
        f"notify_on = {_toml_array(config.notify_on)}\n"
        f"first_check_notify = {_bool_toml(config.first_check_notify)}\n"
        f"schedule_interval_seconds = {config.schedule_interval_seconds}\n"
        f"schedule_jitter_seconds = {config.schedule_jitter_seconds}\n"
        f"run_on_startup = {_bool_toml(config.run_on_startup)}\n"
        f"max_concurrent_checks = {config.max_concurrent_checks}\n"
        f"update_delay_days = {config.update_delay_days}\n"
    )
    notifications = (
        "\n[notifications]\n"
        f"webhook_url = {_toml_string(config.webhook_url)}\n"
        f"discord_webhook = {_toml_string(config.discord_webhook)}\n"
        f"ntfy_url = {_toml_string(config.ntfy_url)}\n"
    )
    portainer = (
        "\n[portainer]\n"
        f"enabled = {_bool_toml(config.portainer.enabled)}\n"
        f"url = {_toml_string(config.portainer.url)}\n"
        f"api_key = {_toml_string(config.portainer.api_key)}\n"
        f"environments = {_toml_array(config.portainer.environments)}\n"
        f"deploy_timeout = {config.portainer.deploy_timeout}\n"
    )
    dockhand = (
        "\n[dockhand]\n"
        f"enabled = {_bool_toml(config.dockhand.enabled)}\n"
        f"url = {_toml_string(config.dockhand.url)}\n"
        f"api_token = {_toml_string(config.dockhand.api_token)}\n"
        f"environment_id = {config.dockhand.environment_id if config.dockhand.environment_id is not None else 0}\n"
        f"deploy_timeout = {config.dockhand.deploy_timeout}\n"
    )
    agents = ""
    for agent in config.agents:
        agents += (
            "\n[[agents]]\n"
            f"name = {_toml_string(agent.name)}\n"
            f"url = {_toml_string(agent.url)}\n"
            f"token = {_toml_string(agent.token)}\n"
            f"enabled = {_bool_toml(agent.enabled)}\n"
        )
    trivy_section = (
        "\n[trivy]\n"
        f"enabled = {_bool_toml(config.trivy.enabled)}\n"
        f"binary_path = {_toml_string(config.trivy.binary_path)}\n"
        f"severity = {_toml_array(config.trivy.severity)}\n"
        f"scanners = {_toml_array(config.trivy.scanners)}\n"
        f"timeout_seconds = {config.trivy.timeout_seconds}\n"
        f"skip_db_update = {_bool_toml(config.trivy.skip_db_update)}\n"
        f"cache_ttl_minutes = {config.trivy.cache_ttl_minutes}\n"
    )
    health_section = (
        "\n[health]\n"
        f"enabled = {_bool_toml(config.health.enabled)}\n"
        f"interval_seconds = {config.health.interval_seconds}\n"
        f"auto_restart = {_bool_toml(config.health.auto_restart)}\n"
        f"restart_unhealthy_only = {_bool_toml(config.health.restart_unhealthy_only)}\n"
        f"unhealthy_after_samples = {config.health.unhealthy_after_samples}\n"
        f"max_restarts_per_hour = {config.health.max_restarts_per_hour}\n"
        f"cooldown_seconds = {config.health.cooldown_seconds}\n"
        f"notify_transitions = {_bool_toml(config.health.notify_transitions)}\n"
    )
    hooks_section = ""
    if config.hooks:
        hooks_section = "\n[hooks]\n"
        for container, hook_cfg in config.hooks.items():
            hooks_section += (
                f"\n[hooks.{_toml_string(container)}]\n"
                f"pre_update = {_toml_array(hook_cfg.pre_update)}\n"
                f"post_update = {_toml_array(hook_cfg.post_update)}\n"
                f"pre_stop = {_toml_array(hook_cfg.pre_stop)}\n"
                f"pre_rollback = {_toml_array(hook_cfg.pre_rollback)}\n"
                f"post_rollback = {_toml_array(hook_cfg.post_rollback)}\n"
            )
    hook_defaults_section = (
        "\n[hook_defaults]\n"
        f"timeout_seconds = {config.hook_defaults.timeout_seconds}\n"
        f"user = {_toml_string(config.hook_defaults.user)}\n"
        f"workdir = {_toml_string(config.hook_defaults.workdir)}\n"
    )
    prune_section = (
        "\n[prune]\n"
        f"enabled = {_bool_toml(config.prune.enabled)}\n"
        f"interval_hours = {config.prune.interval_hours}\n"
        f"run_on_startup = {_bool_toml(config.prune.run_on_startup)}\n"
        f"mode = {_toml_string(config.prune.mode)}\n"
        f"keep_recent_per_repository = {config.prune.keep_recent_per_repository}\n"
        f"notify = {_bool_toml(config.prune.notify)}\n"
    )
    compose_projects = ""
    if config.compose_projects:
        compose_projects = "\n[compose_projects]\n"
        for project, project_cfg in config.compose_projects.items():
            compose_projects += (
                f"\n[compose_projects.{_toml_string(project)}]\n"
                f"workdir = {_toml_string(project_cfg.workdir)}\n"
                f"files = {_toml_array(project_cfg.files)}\n"
                f"project_name = {_toml_string(project_cfg.project_name)}\n"
            )
    auth = (
        "\n[auth]\n"
        f"username = {_toml_string(config.auth.username)}\n"
        f"password_hash = {_toml_string(config.auth.password_hash)}\n"
        f"secret_key = {_toml_string(config.auth.secret_key)}\n"
    )
    return base + notifications + portainer + dockhand + agents + trivy_section + health_section + hooks_section + hook_defaults_section + prune_section + compose_projects + auth


def _parse_dockhand_config(data: object) -> DockhandConfig:
    if not isinstance(data, dict):
        return DockhandConfig()
    raw_env = data.get("environment_id")
    environment_id: int | None = None
    if raw_env is not None and str(raw_env).strip() not in ("", "0"):
        try:
            parsed = int(raw_env)
        except (TypeError, ValueError):
            parsed = 0
        if parsed > 0:
            environment_id = parsed
    return DockhandConfig(
        enabled=parse_bool(data.get("enabled"), False),
        url=str(data.get("url", "")).strip(),
        api_token=str(data.get("api_token", "")).strip(),
        environment_id=environment_id,
        deploy_timeout=parse_float(data.get("deploy_timeout"), 120.0, minimum=15.0),
    )


def _parse_agents(data: object) -> list[AgentConfig]:
    if not isinstance(data, list):
        return []
    agents: list[AgentConfig] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name", "")).strip()
        if not name:
            continue
        agents.append(
            AgentConfig(
                name=name,
                url=str(item.get("url", "")).strip(),
                token=str(item.get("token", "")).strip(),
                enabled=parse_bool(item.get("enabled"), True),
            )
        )
    return agents


def _parse_compose_projects(data: object) -> dict[str, ComposeProjectConfig]:
    if not isinstance(data, dict):
        return {}
    projects: dict[str, ComposeProjectConfig] = {}
    for name, raw_cfg in data.items():
        if not isinstance(raw_cfg, dict):
            continue
        key = str(name).strip()
        if not key:
            continue
        projects[key] = ComposeProjectConfig(
            workdir=str(raw_cfg.get("workdir", "")).strip(),
            files=parse_list(raw_cfg.get("files")),
            project_name=str(raw_cfg.get("project_name", "")).strip(),
        )
    return projects


def host_mount_prefix() -> str:
    """Prefix under which the host's / is bind-mounted into dockwatch's own
    container (e.g. "/hostroot" if docker-compose.yml mounts "/:/hostroot").
    Empty string means dockwatch runs with the host's real paths directly
    (native install, or no host-root mount configured).
    """
    return os.environ.get("HOST_MOUNT_PREFIX", "").rstrip("/")


def resolve_host_path(path: str) -> Path:
    """Translate a host-real path (as recorded in Docker compose labels)
    into the path dockwatch's own process should use to reach it, applying
    HOST_MOUNT_PREFIX if configured.

    Compose labels record paths exactly as seen by whatever ran `docker
    compose up`. On Docker Desktop for Windows that's a Windows path
    (e.g. "D:\\Programs\\stack"), even though dockwatch itself always runs
    inside a Linux container. Docker Desktop exposes the Windows drives
    inside its VM at /run/desktop/mnt/host/<lowercase-drive>/..., which is
    what HOST_MOUNT_PREFIX (typically "/hostroot") is bind-mounted from.
    """
    prefix = host_mount_prefix()
    if not prefix or not path:
        return Path(path)

    windows_match = _WINDOWS_DRIVE_PATH.match(path)
    if windows_match:
        drive, rest = windows_match.groups()
        posix_rest = rest.replace("\\", "/")
        return Path(prefix + f"/run/desktop/mnt/host/{drive.lower()}/{posix_rest}")

    return Path(prefix + path) if path.startswith("/") else Path(prefix) / path


def strip_host_mount_prefix(path: str) -> str:
    """Undo host_mount_prefix() if a caller pasted an already-resolved
    path (e.g. copied from dockwatch's own error/debug output) into a
    field that must hold the host-real path, like compose_projects.workdir.
    """
    prefix = host_mount_prefix()
    if prefix and path.startswith(prefix + "/"):
        return path[len(prefix):]
    return path


def resolve_compose_file(file: str, workdir: str) -> Path:
    """Translate a compose file entry (host-real, absolute or workdir-relative)
    into the path dockwatch's own process should use, applying
    HOST_MOUNT_PREFIX if configured.
    """
    # startswith("/") not Path.is_absolute(): compose label paths are always
    # POSIX (or Windows drive-letter), and this must behave identically when
    # tests run on Windows.
    if file.startswith("/") or _WINDOWS_DRIVE_PATH.match(file):
        return resolve_host_path(file)
    return resolve_host_path(workdir) / file


def validate_compose_project_config(cfg: ComposeProjectConfig) -> list[str]:
    """Best-effort sanity checks against dockwatch's own filesystem view.

    Does not raise. A container's compose labels record paths as seen by
    whatever ran `docker compose up` (host shell, Dockge, Dockhand, etc) —
    those paths may not exist inside dockwatch's own container/mount
    namespace even when they are perfectly correct from Compose's
    perspective. Callers decide whether to block or just warn.
    """
    warnings: list[str] = []
    workdir = cfg.workdir.strip()
    if not workdir:
        warnings.append("workdir is empty.")
    else:
        resolved_workdir = resolve_host_path(workdir)
        if not resolved_workdir.is_dir():
            warnings.append(
                f"workdir '{workdir}' is not a directory dockwatch can see "
                f"(looked at '{resolved_workdir}'). dockwatch needs a bind "
                "mount to this path to run compose commands."
            )
        else:
            for file in cfg.files:
                candidate = resolve_compose_file(file, workdir)
                if not candidate.is_file():
                    warnings.append(f"compose file '{file}' was not found at '{candidate}'.")
    if not cfg.project_name.strip():
        warnings.append("project_name is empty; compose commands will omit the -p flag.")
    return warnings


def _parse_trivy_config(data: object) -> TrivyConfig:
    if not isinstance(data, dict):
        return TrivyConfig()
    severity = parse_list(data.get("severity"))
    return TrivyConfig(
        enabled=parse_bool(data.get("enabled"), False),
        binary_path=str(data.get("binary_path", "trivy")).strip() or "trivy",
        severity=unique_ordered(severity) if severity else ["CRITICAL", "HIGH"],
        scanners=parse_list(data.get("scanners")) or ["vuln"],
        timeout_seconds=parse_int(data.get("timeout_seconds"), 300, minimum=10),
        skip_db_update=parse_bool(data.get("skip_db_update"), False),
        cache_ttl_minutes=parse_int(data.get("cache_ttl_minutes"), 60, minimum=1),
    )


def _normalize_prune_mode(mode: object) -> str:
    value = str(mode)
    return value if value in VALID_PRUNE_MODES else "dangling"


def _parse_health_config(data: object) -> HealthConfig:
    if not isinstance(data, dict):
        return HealthConfig()
    return HealthConfig(
        enabled=parse_bool(data.get("enabled"), False),
        interval_seconds=parse_int(data.get("interval_seconds"), 60, minimum=10),
        auto_restart=parse_bool(data.get("auto_restart"), False),
        restart_unhealthy_only=parse_bool(data.get("restart_unhealthy_only"), True),
        unhealthy_after_samples=parse_int(data.get("unhealthy_after_samples"), 2, minimum=1),
        max_restarts_per_hour=parse_int(data.get("max_restarts_per_hour"), 3, minimum=0),
        cooldown_seconds=parse_int(data.get("cooldown_seconds"), 300, minimum=0),
        notify_transitions=parse_bool(data.get("notify_transitions"), True),
    )


def _parse_hook_config(data: object) -> HookConfig:
    if not isinstance(data, dict):
        return HookConfig()
    return HookConfig(
        pre_update=parse_list(data.get("pre_update")),
        post_update=parse_list(data.get("post_update")),
        pre_stop=parse_list(data.get("pre_stop")),
        pre_rollback=parse_list(data.get("pre_rollback")),
        post_rollback=parse_list(data.get("post_rollback")),
    )


def _parse_hooks(data: object) -> dict[str, HookConfig]:
    if not isinstance(data, dict):
        return {}
    hooks: dict[str, HookConfig] = {}
    for name, raw_cfg in data.items():
        if not isinstance(raw_cfg, dict):
            continue
        key = str(name).strip()
        if not key:
            continue
        hooks[key] = _parse_hook_config(raw_cfg)
    return hooks


def _parse_hook_defaults(data: object) -> HookDefaultsConfig:
    if not isinstance(data, dict):
        return HookDefaultsConfig()
    return HookDefaultsConfig(
        timeout_seconds=_clamp_hook_timeout(parse_int(data.get("timeout_seconds"), 60, minimum=1)),
        user=str(data.get("user", "")).strip(),
        workdir=str(data.get("workdir", "")).strip(),
    )


def _parse_prune_config(data: object) -> PruneConfig:
    if not isinstance(data, dict):
        return PruneConfig()
    return PruneConfig(
        enabled=parse_bool(data.get("enabled"), False),
        interval_hours=parse_int(data.get("interval_hours"), 24, minimum=1),
        run_on_startup=parse_bool(data.get("run_on_startup"), False),
        mode=_normalize_prune_mode(data.get("mode", "dangling")),
        keep_recent_per_repository=parse_int(data.get("keep_recent_per_repository"), 3, minimum=0),
        notify=parse_bool(data.get("notify"), False),
    )


def save_config(config: DockwatchConfig, path: Path = CONFIG_PATH) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    normalized = DockwatchConfig(
        notify_only=unique_ordered(config.notify_only),
        include_tags=unique_ordered(config.include_tags),
        exclude_tags=unique_ordered(config.exclude_tags),
        notify_on=_parse_notify_events(config.notify_on),
        first_check_notify=bool(config.first_check_notify),
        webhook_url=config.webhook_url.strip(),
        discord_webhook=config.discord_webhook.strip(),
        ntfy_url=config.ntfy_url.strip(),
        schedule_interval_seconds=max(10, int(config.schedule_interval_seconds)),
        schedule_jitter_seconds=max(0, int(config.schedule_jitter_seconds)),
        run_on_startup=bool(config.run_on_startup),
        max_concurrent_checks=max(1, int(config.max_concurrent_checks)),
        update_delay_days=max(0, int(config.update_delay_days)),
        portainer=PortainerConfig(
            enabled=bool(config.portainer.enabled),
            url=config.portainer.url.strip(),
            api_key=config.portainer.api_key.strip(),
            environments=unique_ordered(config.portainer.environments),
            deploy_timeout=max(15.0, float(config.portainer.deploy_timeout)),
        ),
        dockhand=DockhandConfig(
            enabled=bool(config.dockhand.enabled),
            url=config.dockhand.url.strip(),
            api_token=config.dockhand.api_token.strip(),
            environment_id=config.dockhand.environment_id,
            deploy_timeout=max(15.0, float(config.dockhand.deploy_timeout)),
        ),
        agents=[
            AgentConfig(
                name=agent.name.strip(),
                url=agent.url.strip(),
                token=agent.token.strip(),
                enabled=bool(agent.enabled),
            )
            for agent in config.agents
            if agent.name.strip()
        ],
        compose_projects={
            key: ComposeProjectConfig(
                workdir=value.workdir.strip(),
                files=unique_ordered(value.files),
                project_name=value.project_name.strip(),
            )
            for key, value in config.compose_projects.items()
            if key.strip()
        },
        trivy=TrivyConfig(
            enabled=bool(config.trivy.enabled),
            binary_path=config.trivy.binary_path.strip() or "trivy",
            severity=unique_ordered(config.trivy.severity) or ["CRITICAL", "HIGH"],
            scanners=unique_ordered(config.trivy.scanners) or ["vuln"],
            timeout_seconds=max(10, int(config.trivy.timeout_seconds)),
            skip_db_update=bool(config.trivy.skip_db_update),
            cache_ttl_minutes=max(1, int(config.trivy.cache_ttl_minutes)),
        ),
        auth=AuthConfig(
            username=config.auth.username.strip(),
            password_hash=config.auth.password_hash.strip(),
            secret_key=config.auth.secret_key.strip(),
        ),
        health=HealthConfig(
            enabled=bool(config.health.enabled),
            interval_seconds=max(10, int(config.health.interval_seconds)),
            auto_restart=bool(config.health.auto_restart),
            restart_unhealthy_only=bool(config.health.restart_unhealthy_only),
            unhealthy_after_samples=max(1, int(config.health.unhealthy_after_samples)),
            max_restarts_per_hour=max(0, int(config.health.max_restarts_per_hour)),
            cooldown_seconds=max(0, int(config.health.cooldown_seconds)),
            notify_transitions=bool(config.health.notify_transitions),
        ),
        hooks={
            key: HookConfig(
                pre_update=unique_ordered(value.pre_update),
                post_update=unique_ordered(value.post_update),
                pre_stop=unique_ordered(value.pre_stop),
                pre_rollback=unique_ordered(value.pre_rollback),
                post_rollback=unique_ordered(value.post_rollback),
            )
            for key, value in config.hooks.items()
            if key.strip()
        },
        hook_defaults=HookDefaultsConfig(
            timeout_seconds=_clamp_hook_timeout(int(config.hook_defaults.timeout_seconds)),
            user=config.hook_defaults.user.strip(),
            workdir=config.hook_defaults.workdir.strip(),
        ),
        prune=PruneConfig(
            enabled=bool(config.prune.enabled),
            interval_hours=max(1, int(config.prune.interval_hours)),
            run_on_startup=bool(config.prune.run_on_startup),
            mode=_normalize_prune_mode(config.prune.mode),
            keep_recent_per_repository=max(0, int(config.prune.keep_recent_per_repository)),
            notify=bool(config.prune.notify),
        ),
    )
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(_to_toml(normalized), encoding="utf-8")
    tmp.replace(path)


def ensure_auth_secret(config: DockwatchConfig, path: Path) -> DockwatchConfig:
    """Guarantee config.auth.secret_key is populated, generating and
    persisting one if missing.

    A stable signing key must survive process restarts, or every issued
    session cookie would invalidate the moment the server restarts.
    """
    if config.auth.secret_key:
        return config
    config.auth.secret_key = secrets.token_hex(32)
    try:
        save_config(config, path)
    except OSError:
        pass
    return config


def _fallback_config(path: Path) -> DockwatchConfig:
    default = DockwatchConfig()
    try:
        save_config(default, path)
    except OSError:
        pass
    return ensure_auth_secret(default, path)


def load_config(path: Path = CONFIG_PATH) -> DockwatchConfig:
    if not path.exists():
        default_config = DockwatchConfig()
        save_config(default_config, path)
        return ensure_auth_secret(default_config, path)

    try:
        content = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return _fallback_config(path)

    if not content.strip():
        return _fallback_config(path)

    try:
        data = tomllib.loads(content)
    except tomllib.TOMLDecodeError:
        return _fallback_config(path)

    if not isinstance(data, dict):
        return _fallback_config(path)

    notifications = data.get("notifications", {}) if isinstance(data, dict) else {}
    portainer = data.get("portainer", {}) if isinstance(data, dict) else {}
    dockhand = data.get("dockhand", {}) if isinstance(data, dict) else {}
    compose_projects = data.get("compose_projects", {}) if isinstance(data, dict) else {}
    trivy_raw = data.get("trivy", {}) if isinstance(data, dict) else {}
    auth_raw = data.get("auth", {}) if isinstance(data, dict) else {}
    agents_raw = data.get("agents", []) if isinstance(data, dict) else []
    health_raw = data.get("health", {}) if isinstance(data, dict) else {}
    hooks_raw = data.get("hooks", {}) if isinstance(data, dict) else {}
    hook_defaults_raw = data.get("hook_defaults", {}) if isinstance(data, dict) else {}
    prune_raw = data.get("prune", {}) if isinstance(data, dict) else {}
    config = DockwatchConfig(
        notify_only=parse_list(data.get("notify_only")),
        include_tags=parse_list(data.get("include_tags")),
        exclude_tags=parse_list(data.get("exclude_tags")),
        notify_on=_parse_notify_events(data.get("notify_on")),
        first_check_notify=parse_bool(data.get("first_check_notify"), False),
        webhook_url=str(notifications.get("webhook_url", "")) if isinstance(notifications, dict) else "",
        discord_webhook=str(notifications.get("discord_webhook", "")) if isinstance(notifications, dict) else "",
        ntfy_url=str(notifications.get("ntfy_url", "")) if isinstance(notifications, dict) else "",
        schedule_interval_seconds=parse_int(data.get("schedule_interval_seconds"), 300, minimum=10),
        schedule_jitter_seconds=parse_int(data.get("schedule_jitter_seconds"), 30, minimum=0),
        run_on_startup=parse_bool(data.get("run_on_startup"), True),
        max_concurrent_checks=parse_int(data.get("max_concurrent_checks"), 5, minimum=1),
        update_delay_days=parse_int(data.get("update_delay_days"), 0, minimum=0),
        portainer=PortainerConfig(
            enabled=parse_bool(portainer.get("enabled"), False) if isinstance(portainer, dict) else False,
            url=str(portainer.get("url", "")) if isinstance(portainer, dict) else "",
            api_key=str(portainer.get("api_key", "")) if isinstance(portainer, dict) else "",
            environments=parse_list(portainer.get("environments")) if isinstance(portainer, dict) else [],
            deploy_timeout=parse_float(portainer.get("deploy_timeout") if isinstance(portainer, dict) else None, 120.0, minimum=15.0),
        ),
        dockhand=_parse_dockhand_config(dockhand),
        agents=_parse_agents(agents_raw),
        compose_projects=_parse_compose_projects(compose_projects),
        trivy=_parse_trivy_config(trivy_raw),
        auth=AuthConfig(
            username=str(auth_raw.get("username", "")) if isinstance(auth_raw, dict) else "",
            password_hash=str(auth_raw.get("password_hash", "")) if isinstance(auth_raw, dict) else "",
            secret_key=str(auth_raw.get("secret_key", "")) if isinstance(auth_raw, dict) else "",
        ),
        health=_parse_health_config(health_raw),
        hooks=_parse_hooks(hooks_raw),
        hook_defaults=_parse_hook_defaults(hook_defaults_raw),
        prune=_parse_prune_config(prune_raw),
    )
    return ensure_auth_secret(config, path)
