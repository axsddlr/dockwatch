"""JSON serializers for dockwatch data models."""

from __future__ import annotations

from dataclasses import asdict, is_dataclass
from enum import Enum
from typing import Any

from packaging.version import Version

from ..agent.protocol import MIN_AGENT_TOKEN_LENGTH
from ..config import (
    AgentConfig,
    ComposeProjectConfig,
    DockwatchConfig,
    HookConfig,
    _clamp_hook_timeout,
    _normalize_prune_mode,
    strip_host_mount_prefix,
)
from ..db import ManifestStore
from ..models import (
    ContainerInfo,
    UpdateResult,
    VersionDiff,
    deployed_display_result,
    remote_display,
)
from ..utils import ensure_list, is_masked, mask_secret


def _serialize_enum(value: Any) -> Any:
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, Version):
        return str(value)
    if is_dataclass(value) and not isinstance(value, type):
        return asdict(value, dict_factory=_custom_dict)
    return value


def _custom_dict(items: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in items:
        if key.startswith("_"):
            continue
        result[key] = _serialize_enum(value)
    return result


def serialize_container_info(info: ContainerInfo) -> dict[str, Any]:
    return _custom_dict([
        (f.name, getattr(info, f.name))
        for f in info.__dataclass_fields__.values()
    ])


def serialize_version_diff(diff: VersionDiff | None) -> dict[str, Any] | None:
    if diff is None:
        return None
    return {
        "bump_type": diff.bump_type,
        "current_parsed": str(diff.current_parsed) if diff.current_parsed else None,
        "latest_parsed": str(diff.latest_parsed) if diff.latest_parsed else None,
        "current_raw": diff.current_raw,
        "latest_raw": diff.latest_raw,
    }


def serialize_update_result(result: UpdateResult) -> dict[str, Any]:
    data: dict[str, Any] = {}
    data["container_info"] = serialize_container_info(result.container_info)
    data["latest_tag"] = result.latest_tag
    data["latest_version"] = result.latest_version
    data["is_outdated"] = result.is_outdated
    data["check_error"] = result.check_error
    data["status"] = result.status
    data["event"] = result.event
    data["deployed_tag"] = result.deployed_tag
    data["deployed_version"] = result.deployed_version
    data["deployed_display"] = deployed_display_result(result)
    data["remote_display"] = remote_display(result)
    data["deployed_digest"] = result.deployed_digest
    data["remote_tag"] = result.remote_tag
    data["remote_digest"] = result.remote_digest
    data["comparison_basis"] = result.comparison_basis
    data["comparison_reason"] = result.comparison_reason
    data["version_status"] = result.version_status
    data["version_diff"] = serialize_version_diff(result.version_diff)
    return data


def serialize_update_results(results: list[UpdateResult]) -> list[dict[str, Any]]:
    return [serialize_update_result(r) for r in results]


def serialize_settings(config: DockwatchConfig, store: ManifestStore) -> dict[str, Any]:
    return {
        "pinned": store.get_pinned(),
        "ignored": store.get_ignored(),
        "auto_update": store.get_auto_update(),
        "health_restart": store.get_health_restart(),
        "notify_only": config.notify_only,
        "include_tags": config.include_tags,
        "exclude_tags": config.exclude_tags,
        "notify_on": config.notify_on,
        "first_check_notify": config.first_check_notify,
        "webhook_url": config.webhook_url,
        "discord_webhook": config.discord_webhook,
        "ntfy_url": config.ntfy_url,
        "schedule_interval_seconds": config.schedule_interval_seconds,
        "schedule_jitter_seconds": config.schedule_jitter_seconds,
        "run_on_startup": config.run_on_startup,
        "max_concurrent_checks": config.max_concurrent_checks,
        "update_delay_days": config.update_delay_days,
        "portainer": {
            "enabled": config.portainer.enabled,
            "url": config.portainer.url,
            "api_key": mask_secret(config.portainer.api_key),
            "environments": config.portainer.environments,
            "deploy_timeout": config.portainer.deploy_timeout,
        },
        "dockhand": {
            "enabled": config.dockhand.enabled,
            "url": config.dockhand.url,
            "api_token": mask_secret(config.dockhand.api_token),
            "environment_id": config.dockhand.environment_id,
            "deploy_timeout": config.dockhand.deploy_timeout,
        },
        "agents": [
            {
                "name": agent.name,
                "url": agent.url,
                "token": mask_secret(agent.token),
                "enabled": agent.enabled,
            }
            for agent in config.agents
        ],
        "trivy": {
            "enabled": config.trivy.enabled,
            "binary_path": config.trivy.binary_path,
            "severity": config.trivy.severity,
            "scanners": config.trivy.scanners,
            "timeout_seconds": config.trivy.timeout_seconds,
            "skip_db_update": config.trivy.skip_db_update,
            "cache_ttl_minutes": config.trivy.cache_ttl_minutes,
        },
        "compose_projects": {
            key: {
                "workdir": value.workdir,
                "files": value.files,
                "project_name": value.project_name,
            }
            for key, value in config.compose_projects.items()
        },
        "health": {
            "enabled": config.health.enabled,
            "interval_seconds": config.health.interval_seconds,
            "auto_restart": config.health.auto_restart,
            "restart_unhealthy_only": config.health.restart_unhealthy_only,
            "unhealthy_after_samples": config.health.unhealthy_after_samples,
            "max_restarts_per_hour": config.health.max_restarts_per_hour,
            "cooldown_seconds": config.health.cooldown_seconds,
            "notify_transitions": config.health.notify_transitions,
        },
        "hooks": {
            name: {
                "pre_update": hook.pre_update,
                "post_update": hook.post_update,
                "pre_stop": hook.pre_stop,
                "pre_rollback": hook.pre_rollback,
                "post_rollback": hook.post_rollback,
            }
            for name, hook in config.hooks.items()
        },
        "hook_defaults": {
            "timeout_seconds": config.hook_defaults.timeout_seconds,
            "user": config.hook_defaults.user,
            "workdir": config.hook_defaults.workdir,
        },
        "prune": {
            "enabled": config.prune.enabled,
            "interval_hours": config.prune.interval_hours,
            "run_on_startup": config.prune.run_on_startup,
            "mode": config.prune.mode,
            "keep_recent_per_repository": config.prune.keep_recent_per_repository,
            "notify": config.prune.notify,
        },
    }


def deserialize_settings(data: dict[str, Any], existing: DockwatchConfig, store: ManifestStore) -> DockwatchConfig:
    if "pinned" in data:
        store.set_pinned(ensure_list(data.get("pinned"), store.get_pinned()))
    if "ignored" in data:
        store.set_ignored(ensure_list(data.get("ignored"), store.get_ignored()))
    if "auto_update" in data:
        store.set_auto_update(ensure_list(data.get("auto_update"), store.get_auto_update()))
    if "health_restart" in data:
        store.set_health_restart(ensure_list(data.get("health_restart"), store.get_health_restart()))
    existing.notify_only = ensure_list(data.get("notify_only", existing.notify_only), existing.notify_only)
    existing.include_tags = ensure_list(data.get("include_tags", existing.include_tags), existing.include_tags)
    existing.exclude_tags = ensure_list(data.get("exclude_tags", existing.exclude_tags), existing.exclude_tags)
    existing.notify_on = ensure_list(data.get("notify_on", existing.notify_on), existing.notify_on)
    existing.first_check_notify = data.get("first_check_notify", existing.first_check_notify)
    existing.webhook_url = str(data.get("webhook_url", existing.webhook_url))
    existing.discord_webhook = str(data.get("discord_webhook", existing.discord_webhook))
    existing.ntfy_url = str(data.get("ntfy_url", existing.ntfy_url))
    existing.schedule_interval_seconds = int(data.get("schedule_interval_seconds", existing.schedule_interval_seconds))
    existing.schedule_jitter_seconds = int(data.get("schedule_jitter_seconds", existing.schedule_jitter_seconds))
    existing.run_on_startup = bool(data.get("run_on_startup", existing.run_on_startup))
    existing.max_concurrent_checks = int(data.get("max_concurrent_checks", existing.max_concurrent_checks))
    existing.update_delay_days = int(data.get("update_delay_days", existing.update_delay_days))

    portainer_data = data.get("portainer", {})
    if isinstance(portainer_data, dict):
        existing.portainer.enabled = bool(portainer_data.get("enabled", existing.portainer.enabled))
        existing.portainer.url = str(portainer_data.get("url", existing.portainer.url))
        new_key = str(portainer_data.get("api_key", existing.portainer.api_key))
        existing.portainer.api_key = existing.portainer.api_key if is_masked(new_key) else new_key
        existing.portainer.environments = ensure_list(
            portainer_data.get("environments", existing.portainer.environments),
            existing.portainer.environments,
        )
        existing.portainer.deploy_timeout = max(
            15.0, float(portainer_data.get("deploy_timeout", existing.portainer.deploy_timeout))
        )

    dockhand_data = data.get("dockhand", {})
    if isinstance(dockhand_data, dict):
        existing.dockhand.enabled = bool(dockhand_data.get("enabled", existing.dockhand.enabled))
        existing.dockhand.url = str(dockhand_data.get("url", existing.dockhand.url))
        new_token = str(dockhand_data.get("api_token", existing.dockhand.api_token))
        existing.dockhand.api_token = existing.dockhand.api_token if is_masked(new_token) else new_token
        raw_env = dockhand_data.get("environment_id", existing.dockhand.environment_id)
        if raw_env is None or str(raw_env).strip() in ("", "0"):
            existing.dockhand.environment_id = None
        else:
            try:
                parsed_env = int(raw_env)
            except (TypeError, ValueError):
                parsed_env = 0
            existing.dockhand.environment_id = parsed_env if parsed_env > 0 else None
        existing.dockhand.deploy_timeout = max(
            15.0, float(dockhand_data.get("deploy_timeout", existing.dockhand.deploy_timeout))
        )

    if "agents" in data:
        agents_data = data.get("agents")
        if isinstance(agents_data, list):
            existing_agents = {agent.name: agent for agent in existing.agents}
            seen_names: set[str] = set()
            parsed: list[AgentConfig] = []
            for item in agents_data:
                if not isinstance(item, dict):
                    continue
                name = str(item.get("name", "")).strip()
                if not name:
                    continue
                if name in seen_names:
                    raise ValueError(f"duplicate agent name: '{name}'")
                seen_names.add(name)
                prior = existing_agents.get(name)
                raw_token = str(item.get("token", ""))
                token = (prior.token if prior is not None and is_masked(raw_token) else raw_token).strip()
                if token and len(token) < MIN_AGENT_TOKEN_LENGTH:
                    raise ValueError(
                        f"agent '{name}' token must be at least {MIN_AGENT_TOKEN_LENGTH} characters"
                    )
                parsed.append(
                    AgentConfig(
                        name=name,
                        url=str(item.get("url", "")).strip(),
                        token=token,
                        enabled=bool(item.get("enabled", True)),
                    )
                )
            existing.agents = parsed

    trivy_data = data.get("trivy", {})
    if isinstance(trivy_data, dict):
        existing.trivy.enabled = bool(trivy_data.get("enabled", existing.trivy.enabled))
        existing.trivy.binary_path = str(trivy_data.get("binary_path", existing.trivy.binary_path))
        existing.trivy.severity = ensure_list(trivy_data.get("severity", existing.trivy.severity), existing.trivy.severity)
        existing.trivy.scanners = ensure_list(trivy_data.get("scanners", existing.trivy.scanners), existing.trivy.scanners)
        existing.trivy.timeout_seconds = int(trivy_data.get("timeout_seconds", existing.trivy.timeout_seconds))
        existing.trivy.skip_db_update = bool(trivy_data.get("skip_db_update", existing.trivy.skip_db_update))
        existing.trivy.cache_ttl_minutes = int(trivy_data.get("cache_ttl_minutes", existing.trivy.cache_ttl_minutes))

    compose_data = data.get("compose_projects", None)
    if isinstance(compose_data, dict):
        projects: dict[str, ComposeProjectConfig] = {}
        for key, raw_cfg in compose_data.items():
            if not isinstance(raw_cfg, dict):
                continue
            project_key = str(key).strip()
            if not project_key:
                continue
            projects[project_key] = ComposeProjectConfig(
                workdir=strip_host_mount_prefix(str(raw_cfg.get("workdir", ""))),
                files=ensure_list(raw_cfg.get("files", []), []),
                project_name=str(raw_cfg.get("project_name", "")),
            )
        existing.compose_projects = projects

    health_data = data.get("health", {})
    if isinstance(health_data, dict):
        existing.health.enabled = bool(health_data.get("enabled", existing.health.enabled))
        existing.health.interval_seconds = max(
            10, int(health_data.get("interval_seconds", existing.health.interval_seconds))
        )
        existing.health.auto_restart = bool(health_data.get("auto_restart", existing.health.auto_restart))
        existing.health.restart_unhealthy_only = bool(
            health_data.get("restart_unhealthy_only", existing.health.restart_unhealthy_only)
        )
        existing.health.unhealthy_after_samples = max(
            1, int(health_data.get("unhealthy_after_samples", existing.health.unhealthy_after_samples))
        )
        existing.health.max_restarts_per_hour = max(
            0, int(health_data.get("max_restarts_per_hour", existing.health.max_restarts_per_hour))
        )
        existing.health.cooldown_seconds = max(
            0, int(health_data.get("cooldown_seconds", existing.health.cooldown_seconds))
        )
        existing.health.notify_transitions = bool(
            health_data.get("notify_transitions", existing.health.notify_transitions)
        )

    hooks_data = data.get("hooks", None)
    if isinstance(hooks_data, dict):
        hooks: dict[str, HookConfig] = {}
        for name, raw_cfg in hooks_data.items():
            if not isinstance(raw_cfg, dict):
                continue
            key = str(name).strip()
            if not key:
                continue
            hooks[key] = HookConfig(
                pre_update=ensure_list(raw_cfg.get("pre_update", []), []),
                post_update=ensure_list(raw_cfg.get("post_update", []), []),
                pre_stop=ensure_list(raw_cfg.get("pre_stop", []), []),
                pre_rollback=ensure_list(raw_cfg.get("pre_rollback", []), []),
                post_rollback=ensure_list(raw_cfg.get("post_rollback", []), []),
            )
        existing.hooks = hooks

    hook_defaults_data = data.get("hook_defaults", {})
    if isinstance(hook_defaults_data, dict):
        existing.hook_defaults.timeout_seconds = _clamp_hook_timeout(
            int(hook_defaults_data.get("timeout_seconds", existing.hook_defaults.timeout_seconds))
        )
        existing.hook_defaults.user = str(hook_defaults_data.get("user", existing.hook_defaults.user))
        existing.hook_defaults.workdir = str(hook_defaults_data.get("workdir", existing.hook_defaults.workdir))

    prune_data = data.get("prune", {})
    if isinstance(prune_data, dict):
        existing.prune.enabled = bool(prune_data.get("enabled", existing.prune.enabled))
        existing.prune.interval_hours = max(
            1, int(prune_data.get("interval_hours", existing.prune.interval_hours))
        )
        existing.prune.run_on_startup = bool(prune_data.get("run_on_startup", existing.prune.run_on_startup))
        existing.prune.mode = _normalize_prune_mode(prune_data.get("mode", existing.prune.mode))
        existing.prune.keep_recent_per_repository = max(
            0, int(prune_data.get("keep_recent_per_repository", existing.prune.keep_recent_per_repository))
        )
        existing.prune.notify = bool(prune_data.get("notify", existing.prune.notify))

    return existing
