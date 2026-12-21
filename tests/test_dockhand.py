from __future__ import annotations

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from dockwatch.api.serializers import deserialize_settings, serialize_settings
from dockwatch.config import DockhandConfig, DockwatchConfig, load_config, save_config
from dockwatch.db import ManifestStore
from dockwatch.hooks import HookOutcome, HookPhase, HookResult
from dockwatch.integrations.dockhand import DockhandClient, DockhandError
from dockwatch.models import ContainerInfo, RegistryType, UpdateResult
from dockwatch.updater import (
    UpdateExecutionResult,
    build_rollback_plan,
    build_update_plan,
    execute_dockhand_compose_update,
    execute_plan,
    execute_update,
)


class _Response:
    def __init__(self, status_code: int, payload, url: str = "http://dockhand.test/api/stacks") -> None:
        self.status_code = status_code
        self._payload = payload
        self.request = httpx.Request("GET", url)
        self.text = str(payload)

    def json(self):
        return self._payload


class _MockAsyncClient:
    def __init__(self, responses: list[_Response]) -> None:
        self.responses = responses
        self.calls: list[tuple[str, str, dict | None, dict | None, dict | None]] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def request(
        self,
        method: str,
        url: str,
        headers: dict | None = None,
        params: dict | None = None,
        json: dict | None = None,
    ):
        self.calls.append((method, url, headers, params, json))
        return self.responses.pop(0)


def _result(**overrides) -> UpdateResult:
    container_kwargs = {
        "name": "web",
        "container_id": "abcdef123456",
        "image_ref": "nginx:1.0.0",
        "registry": RegistryType.DOCKERHUB,
        "namespace": "library",
        "image_name": "nginx",
        "current_tag": "1.0.0",
        "compose_project": "media",
        "compose_service": "web",
    }
    container_kwargs.update(overrides.pop("container_overrides", {}))
    return UpdateResult(
        container_info=ContainerInfo(**container_kwargs),
        is_outdated=True,
        deployed_tag="1.0.0",
        remote_tag="1.1.0",
        comparison_basis="version",
        **overrides,
    )


def _dockhand_config(**overrides) -> DockwatchConfig:
    values = {
        "enabled": True,
        "url": "http://dockhand.test",
        "api_token": "dh_test_token",
        "environment_id": 1,
        "deploy_timeout": 120.0,
    }
    values.update(overrides)
    return DockwatchConfig(dockhand=DockhandConfig(**values))


class DockhandClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_list_environments_uses_bearer_token(self) -> None:
        mock = _MockAsyncClient([_Response(200, [{"id": 1, "name": "local"}])])
        with patch("dockwatch.integrations.dockhand.httpx.AsyncClient", return_value=mock):
            client = DockhandClient(base_url="http://dockhand.test/", api_token="dh_token")
            envs = await client.list_environments()

        self.assertEqual([(e.id, e.name) for e in envs], [(1, "local")])
        method, url, headers, _params, _json = mock.calls[0]
        self.assertEqual((method, url), ("GET", "http://dockhand.test/api/environments"))
        self.assertEqual(headers["Authorization"], "Bearer dh_token")
        self.assertEqual(headers["Accept"], "application/json")

    async def test_find_stack_by_name_uses_environment(self) -> None:
        mock = _MockAsyncClient([
            _Response(200, [{"name": "other"}, {"name": "media"}, "junk"]),
        ])
        with patch("dockwatch.integrations.dockhand.httpx.AsyncClient", return_value=mock):
            client = DockhandClient(base_url="http://dockhand.test", api_token="dh_token")
            stack = await client.find_stack_by_name("media", 7)

        self.assertEqual(stack["name"], "media")
        _, _, _, params, _ = mock.calls[0]
        self.assertEqual(params, {"env": 7})

    async def test_find_stack_returns_none_when_missing(self) -> None:
        mock = _MockAsyncClient([_Response(200, [{"name": "other"}])])
        with patch("dockwatch.integrations.dockhand.httpx.AsyncClient", return_value=mock):
            client = DockhandClient(base_url="http://dockhand.test", api_token="dh_token")
            stack = await client.find_stack_by_name("media", 7)

        self.assertIsNone(stack)

    async def test_get_stack_compose_returns_content_and_hash(self) -> None:
        mock = _MockAsyncClient([
            _Response(200, {"content": "services:\n  web:\n    image: nginx:1.0.0\n", "hash": "abc"}),
        ])
        with patch("dockwatch.integrations.dockhand.httpx.AsyncClient", return_value=mock):
            client = DockhandClient(base_url="http://dockhand.test", api_token="dh_token")
            payload = await client.get_stack_compose("media", 7)

        self.assertEqual(payload["hash"], "abc")
        _, url, _, params, _ = mock.calls[0]
        self.assertEqual(url, "http://dockhand.test/api/stacks/media/compose")
        self.assertEqual(params, {"env": 7})

    async def test_save_stack_compose_sends_hash_restart_and_pull(self) -> None:
        mock = _MockAsyncClient([_Response(200, {"success": True, "hash": "def"})])
        with patch("dockwatch.integrations.dockhand.httpx.AsyncClient", return_value=mock):
            client = DockhandClient(base_url="http://dockhand.test", api_token="dh_token")
            await client.save_stack_compose(
                "media", 7, content="services:\n  web:\n    image: nginx:1.1.0\n", expected_hash="abc",
            )

        method, url, _headers, params, body = mock.calls[0]
        self.assertEqual(method, "PUT")
        self.assertEqual(url, "http://dockhand.test/api/stacks/media/compose")
        self.assertEqual(params, {"env": 7})
        self.assertEqual(body["expectedHash"], "abc")
        self.assertTrue(body["restart"])
        self.assertTrue(body["pull"])

    async def test_save_stack_compose_reports_api_error(self) -> None:
        mock = _MockAsyncClient([_Response(409, {"error": "The compose file changed on disk"})])
        with patch("dockwatch.integrations.dockhand.httpx.AsyncClient", return_value=mock):
            client = DockhandClient(base_url="http://dockhand.test", api_token="dh_token")
            with self.assertRaises(DockhandError) as ctx:
                await client.save_stack_compose("media", 7, content="services: {}", expected_hash="abc")

        self.assertIn("changed on disk", str(ctx.exception))

    async def test_save_stack_compose_requires_expected_hash(self) -> None:
        with patch("dockwatch.integrations.dockhand.httpx.AsyncClient") as client_cls:
            client = DockhandClient(base_url="http://dockhand.test", api_token="dh_token")
            with self.assertRaises(DockhandError):
                await client.save_stack_compose("media", 7, content="services: {}", expected_hash="")
            with self.assertRaises(DockhandError):
                await client.save_stack_compose("media", 7, content="services: {}", expected_hash="   ")

        client_cls.assert_not_called()

    async def test_save_stack_compose_requires_success_true(self) -> None:
        for payload in (
            {"success": False, "error": "redeploy failed"},
            {"success": False},
            {"error": "bad request"},
            {},
            {"success": 1},
            {"success": "true"},
        ):
            mock = _MockAsyncClient([_Response(200, payload)])
            with self.subTest(payload=payload), patch(
                "dockwatch.integrations.dockhand.httpx.AsyncClient", return_value=mock
            ):
                client = DockhandClient(base_url="http://dockhand.test", api_token="dh_token")
                with self.assertRaises(DockhandError):
                    await client.save_stack_compose("media", 7, content="services: {}", expected_hash="abc")

    async def test_connection_requires_token(self) -> None:
        with self.assertRaises(DockhandError):
            DockhandClient(base_url="http://dockhand.test", api_token="")


class DockhandPlanTests(unittest.TestCase):
    def test_unconfigured_compose_uses_dockhand_when_enabled(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())

        self.assertTrue(plan.allowed)
        self.assertEqual(plan.mode, "dockhand-compose")
        self.assertEqual(plan.compose_project, "media")
        self.assertEqual(plan.remote_tag, "1.1.0")

    def test_configured_local_compose_wins_over_dockhand(self) -> None:
        config = _dockhand_config()
        from dockwatch.config import ComposeProjectConfig

        config.compose_projects = {"media": ComposeProjectConfig(workdir="/srv/media")}
        plan = build_update_plan(_result(), config)

        self.assertEqual(plan.mode, "compose")

    def test_enabled_without_environment_blocks_with_reason(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config(environment_id=None))

        self.assertFalse(plan.allowed)
        self.assertIn("environment_id", plan.reason or "")

    def test_enabled_without_url_or_token_blocks_with_reason(self) -> None:
        url_plan = build_update_plan(_result(), _dockhand_config(url=""))
        token_plan = build_update_plan(_result(), _dockhand_config(api_token=""))

        self.assertFalse(url_plan.allowed)
        self.assertIn("URL", url_plan.reason or "")
        self.assertFalse(token_plan.allowed)
        self.assertIn("API token", token_plan.reason or "")

    def test_rollback_uses_dockhand_when_unconfigured(self) -> None:
        plan = build_rollback_plan(_result(), _dockhand_config(), old_tag="0.9.0", new_tag="1.0.0")

        self.assertTrue(plan.allowed)
        self.assertEqual(plan.mode, "dockhand-compose")
        self.assertEqual(plan.remote_tag, "0.9.0")

    def test_rollback_blocks_clearly_when_dockhand_incomplete(self) -> None:
        plan = build_rollback_plan(
            _result(), _dockhand_config(environment_id=None), old_tag="0.9.0", new_tag="1.0.0",
        )

        self.assertFalse(plan.allowed)
        self.assertEqual(plan.mode, "dockhand-compose")
        self.assertIn("environment_id", plan.reason or "")


class DockhandExecutionTests(unittest.IsolatedAsyncioTestCase):
    async def test_executes_through_dockhand_api_and_rewrites_tag(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        fake_client = MagicMock()
        fake_client.find_stack_by_name = AsyncMock(return_value={"name": "media"})
        fake_client.get_stack_compose = AsyncMock(return_value={
            "content": "services:\n  web:\n    image: nginx:1.0.0\n",
            "hash": "hash-1",
        })
        fake_client.save_stack_compose = AsyncMock(return_value={"success": True, "hash": "hash-2"})
        with patch("dockwatch.updater.DockhandClient", return_value=fake_client):
            result = await execute_plan(plan, _dockhand_config())

        self.assertTrue(result.success)
        self.assertEqual(result.mode, "dockhand-compose")
        fake_client.save_stack_compose.assert_awaited_once_with(
            "media",
            1,
            content="services:\n  web:\n    image: nginx:1.1.0\n",
            expected_hash="hash-1",
        )

    async def test_missing_stack_fails_without_saving(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        fake_client = MagicMock()
        fake_client.find_stack_by_name = AsyncMock(return_value=None)
        fake_client.save_stack_compose = AsyncMock()
        with patch("dockwatch.updater.DockhandClient", return_value=fake_client):
            result = await execute_plan(plan, _dockhand_config())

        self.assertFalse(result.success)
        self.assertIn("no Dockhand stack named 'media'", result.message)
        fake_client.save_stack_compose.assert_not_awaited()

    async def test_missing_image_line_fails_without_saving(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        fake_client = MagicMock()
        fake_client.find_stack_by_name = AsyncMock(return_value={"name": "media"})
        fake_client.get_stack_compose = AsyncMock(return_value={
            "content": "services:\n  web:\n    image: nginx:latest\n",
            "hash": "hash-1",
        })
        fake_client.save_stack_compose = AsyncMock()
        with patch("dockwatch.updater.DockhandClient", return_value=fake_client):
            result = await execute_plan(plan, _dockhand_config())

        self.assertFalse(result.success)
        self.assertIn("could not find", result.message)
        fake_client.save_stack_compose.assert_not_awaited()

    async def test_disabled_integration_refuses_to_execute(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        result = await execute_plan(plan, _dockhand_config(enabled=False))

        self.assertFalse(result.success)
        self.assertIn("disabled", result.message)

    async def test_missing_hash_fails_closed_without_saving(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        fake_client = MagicMock()
        fake_client.find_stack_by_name = AsyncMock(return_value={"name": "media"})
        fake_client.get_stack_compose = AsyncMock(return_value={
            "content": "services:\n  web:\n    image: nginx:1.0.0\n",
            "hash": "",
        })
        fake_client.save_stack_compose = AsyncMock()
        with patch("dockwatch.updater.DockhandClient", return_value=fake_client):
            result = await execute_plan(plan, _dockhand_config())

        self.assertFalse(result.success)
        self.assertIn("conflict hash", result.message)
        fake_client.save_stack_compose.assert_not_awaited()

    async def test_conflict_error_from_dockhand_is_surfaced(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        fake_client = MagicMock()
        fake_client.find_stack_by_name = AsyncMock(return_value={"name": "media"})
        fake_client.get_stack_compose = AsyncMock(return_value={
            "content": "services:\n  web:\n    image: nginx:1.0.0\n",
            "hash": "hash-1",
        })
        fake_client.save_stack_compose = AsyncMock(
            side_effect=DockhandError("The compose file changed on disk since it was opened")
        )
        with patch("dockwatch.updater.DockhandClient", return_value=fake_client):
            result = await execute_plan(plan, _dockhand_config())

        self.assertFalse(result.success)
        self.assertIn("changed on disk", result.message)

    async def test_incomplete_config_returns_error_before_client_and_hooks(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        config = _dockhand_config(url="")
        with patch("dockwatch.updater.DockhandClient") as client_cls, patch(
            "dockwatch.updater._make_async_hook_runner"
        ) as hook_factory, patch.dict("os.environ", {"DOCKWATCH_ENABLE_HOOKS": "true"}):
            result = await execute_dockhand_compose_update(plan, config)

        self.assertFalse(result.success)
        self.assertIn("URL", result.message)
        client_cls.assert_not_called()
        hook_factory.assert_not_called()

    def _hook_config(self) -> DockwatchConfig:
        from dockwatch.config import HookConfig

        config = _dockhand_config()
        config.hooks = {"web": HookConfig(
            pre_update=["echo pre"],
            post_update=["echo post"],
            pre_stop=["echo stop"],
            pre_rollback=["echo prerollback"],
            post_rollback=["echo postrollback"],
        )}
        return config

    def _successful_client(self) -> MagicMock:
        client = MagicMock()
        client.find_stack_by_name = AsyncMock(return_value={"name": "media"})
        client.get_stack_compose = AsyncMock(return_value={
            "content": "services:\n  web:\n    image: nginx:1.0.0\n",
            "hash": "hash-1",
        })
        client.save_stack_compose = AsyncMock(return_value={"success": True, "hash": "hash-2"})
        return client

    async def test_blocking_pre_update_hook_aborts_before_api_call(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        config = self._hook_config()
        ran: list[HookPhase] = []

        def runner(phase, info, config_, *, store=None, environment_id=None):
            ran.append(phase)
            if phase == HookPhase.PRE_UPDATE:
                return HookOutcome([HookResult(phase, "exit 1", 1, "", False, 0, None)])
            return HookOutcome([])

        fake_client = self._successful_client()
        with patch("dockwatch.updater.DockhandClient", return_value=fake_client), patch(
            "dockwatch.updater.ManifestStore"
        ), patch("dockwatch.updater.run_phase", side_effect=runner), patch.dict(
            "os.environ", {"DOCKWATCH_ENABLE_HOOKS": "true"}
        ):
            result = await execute_plan(plan, config)

        self.assertFalse(result.success)
        self.assertIn("pre_update hook failed", result.message)
        self.assertIn(HookPhase.PRE_UPDATE, ran)
        fake_client.save_stack_compose.assert_not_awaited()

    async def test_update_hooks_run_only_applicable_phases(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        config = self._hook_config()
        ran: list[HookPhase] = []

        def runner(phase, info, config_, *, store=None, environment_id=None):
            ran.append(phase)
            return HookOutcome([HookResult(phase, "echo", 0, "", False, 0, None)])

        with patch("dockwatch.updater.DockhandClient", return_value=self._successful_client()), patch(
            "dockwatch.updater.ManifestStore"
        ), patch("dockwatch.updater.run_phase", side_effect=runner), patch.dict(
            "os.environ", {"DOCKWATCH_ENABLE_HOOKS": "true"}
        ):
            result = await execute_plan(plan, config)

        self.assertTrue(result.success)
        self.assertEqual(ran, [HookPhase.PRE_UPDATE, HookPhase.POST_UPDATE])

    async def test_rollback_uses_rollback_hooks_and_reports_rollback(self) -> None:
        config = self._hook_config()
        plan = build_rollback_plan(_result(), config, old_tag="0.9.0", new_tag="1.0.0")
        ran: list[HookPhase] = []

        def runner(phase, info, config_, *, store=None, environment_id=None):
            ran.append(phase)
            return HookOutcome([HookResult(phase, "echo", 0, "", False, 0, None)])

        fake_client = self._successful_client()
        with patch("dockwatch.updater.DockhandClient", return_value=fake_client), patch(
            "dockwatch.updater.ManifestStore"
        ), patch("dockwatch.updater.run_phase", side_effect=runner), patch.dict(
            "os.environ", {"DOCKWATCH_ENABLE_HOOKS": "true"}
        ):
            result = await execute_plan(plan, config)

        self.assertTrue(result.success)
        self.assertIn("rolled back", result.message)
        self.assertEqual(ran, [HookPhase.POST_ROLLBACK])
        saved = fake_client.save_stack_compose.await_args.kwargs["content"]
        self.assertIn("nginx:0.9.0", saved)

    async def test_sync_executor_rejects_dockhand_mode(self) -> None:
        plan = build_update_plan(_result(), _dockhand_config())
        result = execute_update(plan, _dockhand_config())

        self.assertFalse(result.success)
        self.assertIn("execute_plan", result.message)


class DockhandCliTests(unittest.TestCase):
    def test_cli_update_dispatches_through_execute_plan(self) -> None:
        from typer.testing import CliRunner

        from dockwatch.main import app
        from dockwatch.sources import SourceDiscoveryResult

        container = ContainerInfo(
            name="web",
            container_id="abcdef123456",
            image_ref="nginx:1.0.0",
            registry=RegistryType.DOCKERHUB,
            namespace="library",
            image_name="nginx",
            current_tag="1.0.0",
            compose_project="media",
            compose_service="web",
        )
        check_result = _result(container_overrides={
            "name": "web",
            "container_id": "abcdef123456",
            "image_ref": "nginx:1.0.0",
            "compose_project": "media",
            "compose_service": "web",
        })
        execution = UpdateExecutionResult(True, "dockhand-compose", "updated Dockhand stack service 'web'")
        fake_store = MagicMock()
        fake_store.count_users.return_value = 1
        with patch("dockwatch.main.load_config", return_value=_dockhand_config()), patch(
            "dockwatch.main.discover_containers",
            new=AsyncMock(return_value=SourceDiscoveryResult(containers=[container])),
        ), patch(
            "dockwatch.main.check_all", new=AsyncMock(return_value=[check_result]),
        ), patch(
            "dockwatch.main.ManifestStore", return_value=fake_store
        ), patch(
            "dockwatch.main.execute_plan", new=AsyncMock(return_value=execution),
        ) as execute_plan_mock, patch(
            "dockwatch.main.get_running_containers", return_value=[],
        ):
            result = CliRunner().invoke(app, ["update", "web", "--yes"])

        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("updated Dockhand stack service", result.stdout)
        execute_plan_mock.assert_awaited_once()


class DockhandSettingsTests(unittest.TestCase):
    def test_config_round_trip(self) -> None:
        with TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.toml"
            config = _dockhand_config(environment_id=3, deploy_timeout=180.0)
            save_config(config, path)
            loaded = load_config(path)

        self.assertTrue(loaded.dockhand.enabled)
        self.assertEqual(loaded.dockhand.url, "http://dockhand.test")
        self.assertEqual(loaded.dockhand.api_token, "dh_test_token")
        self.assertEqual(loaded.dockhand.environment_id, 3)
        self.assertEqual(loaded.dockhand.deploy_timeout, 180.0)

    def test_serializer_masks_token_and_round_trips(self) -> None:
        with TemporaryDirectory() as tmp_dir:
            store = ManifestStore(path=Path(tmp_dir) / "test.db")
            config = _dockhand_config()
            serialized = serialize_settings(config, store)
            masked = serialized["dockhand"]["api_token"]
            self.assertNotEqual(masked, "dh_test_token")
            existing = DockwatchConfig(dockhand=DockhandConfig(api_token="dh_test_token"))
            restored = deserialize_settings(serialized, existing, store)

        self.assertTrue(restored.dockhand.enabled)
        self.assertEqual(restored.dockhand.url, "http://dockhand.test")
        self.assertEqual(restored.dockhand.api_token, "dh_test_token")
        self.assertEqual(restored.dockhand.environment_id, 1)


class TestDockhandSettingsApi:
    def _setup(self, tmp_path, monkeypatch, token: str = "dh_saved_token"):
        from fastapi.testclient import TestClient

        import dockwatch.config as config_module
        import dockwatch.db as db_module
        from dockwatch.api import deps as deps_module
        from dockwatch.api import rate_limit
        from dockwatch.api.app import create_app

        rate_limit._buckets.clear()
        config_path = tmp_path / "config.toml"
        db_path = tmp_path / "manifests.db"
        monkeypatch.setattr(config_module, "CONFIG_PATH", config_path)
        monkeypatch.setattr(config_module.load_config, "__defaults__", (config_path,))
        monkeypatch.setattr(config_module.save_config, "__defaults__", (config_path,))
        monkeypatch.setattr(db_module, "STATE_DB_PATH", db_path)
        monkeypatch.setattr(db_module.ManifestStore.__init__, "__defaults__", (db_path,))

        config = config_module.load_config(config_path)
        config.auth.username = "admin"
        config.auth.password_hash = config_module.hash_password("correct-password")
        config.dockhand = DockhandConfig(
            enabled=True,
            url="http://dockhand.test",
            api_token=token,
            environment_id=1,
        )
        config_module.save_config(config, config_path)

        store = db_module.ManifestStore()
        store.create_user("admin", config.auth.password_hash, "admin")
        deps_module._store = db_module.ManifestStore(path=db_path)

        client = TestClient(create_app())
        client.post("/api/auth/login", json={"username": "admin", "password": "correct-password"})
        return client

    def test_test_dockhand_resolves_masked_saved_token(self, tmp_path, monkeypatch) -> None:
        from dockwatch.integrations.dockhand import DockhandEnvironment
        from dockwatch.utils import mask_secret

        client = self._setup(tmp_path, monkeypatch)
        fake = MagicMock()
        fake.test_connection = AsyncMock(return_value=[DockhandEnvironment(id=1, name="local")])
        with patch("dockwatch.api.routes.settings.DockhandClient", return_value=fake) as cls:
            response = client.post(
                "/api/settings/test-dockhand",
                json={"url": "http://dockhand.test", "api_token": mask_secret("dh_saved_token")},
            )

        assert response.status_code == 200
        assert response.json()["environments"] == [{"id": 1, "name": "local"}]
        cls.assert_called_once_with(base_url="http://dockhand.test", api_token="dh_saved_token")
        fake.test_connection.assert_awaited_once()

    def test_test_dockhand_rejects_masked_token_without_saved_value(self, tmp_path, monkeypatch) -> None:
        from dockwatch.utils import mask_secret

        client = self._setup(tmp_path, monkeypatch, token="")
        with patch("dockwatch.api.routes.settings.DockhandClient") as cls:
            response = client.post(
                "/api/settings/test-dockhand",
                json={"url": "http://dockhand.test", "api_token": mask_secret("dh_some_token")},
            )

        assert response.status_code == 422
        assert "Re-enter" in response.json()["detail"]
        cls.assert_not_called()

    def test_test_dockhand_rejects_masked_token_for_different_url(self, tmp_path, monkeypatch) -> None:
        from dockwatch.utils import mask_secret

        client = self._setup(tmp_path, monkeypatch)
        with patch("dockwatch.api.routes.settings.DockhandClient") as cls:
            response = client.post(
                "/api/settings/test-dockhand",
                json={"url": "http://attacker.test", "api_token": mask_secret("dh_saved_token")},
            )

        assert response.status_code == 422
        assert "saved Dockhand URL" in response.json()["detail"]
        cls.assert_not_called()

    def test_test_dockhand_accepts_masked_token_for_saved_url_with_trailing_slash(
        self, tmp_path, monkeypatch
    ) -> None:
        from dockwatch.integrations.dockhand import DockhandEnvironment
        from dockwatch.utils import mask_secret

        client = self._setup(tmp_path, monkeypatch)
        fake = MagicMock()
        fake.test_connection = AsyncMock(return_value=[DockhandEnvironment(id=1, name="local")])
        with patch("dockwatch.api.routes.settings.DockhandClient", return_value=fake) as cls:
            response = client.post(
                "/api/settings/test-dockhand",
                json={"url": "http://dockhand.test/", "api_token": mask_secret("dh_saved_token")},
            )

        assert response.status_code == 200
        cls.assert_called_once_with(base_url="http://dockhand.test/", api_token="dh_saved_token")

    def test_put_settings_rejects_invalid_dockhand_url_scheme(self, tmp_path, monkeypatch) -> None:
        client = self._setup(tmp_path, monkeypatch)
        response = client.put("/api/settings", json={"dockhand": {"url": "ftp://dockhand.test"}})

        assert response.status_code == 422
        assert "scheme" in response.json()["detail"].lower()
