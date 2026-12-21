"""Reliability regressions for API, WebSocket, agent and remote integrations.

All tests are offline/mocked: no Docker, agent, Portainer or network calls.
"""
from __future__ import annotations

import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from dockwatch.agent.protocol import deserialize_container_info
from dockwatch.api.ws import ConnectionManager
from dockwatch.integrations.agent import AgentClient, AgentError
from dockwatch.integrations.portainer import PortainerClient
from dockwatch.models import TrivyScanResult


class _FakeWebSocket:
    def __init__(self, *, fail: bool = False, hang: bool = False) -> None:
        self.fail = fail
        self.hang = hang
        self.close = AsyncMock()
        self.sent: list[str] = []

    async def send_text(self, message: str) -> None:
        if self.fail:
            raise RuntimeError("connection closed")
        if self.hang:
            await asyncio.Event().wait()
        self.sent.append(message)


class WsBroadcastReliabilityTests(unittest.IsolatedAsyncioTestCase):
    async def test_hung_socket_times_out_without_blocking_healthy_clients(self) -> None:
        manager = ConnectionManager(send_timeout=0.05)
        good = _FakeWebSocket()
        hung = _FakeWebSocket(hang=True)
        async def stalled_close(**kwargs):
            await asyncio.Event().wait()

        hung.close.side_effect = stalled_close
        dead = _FakeWebSocket(fail=True)
        manager.active = [good, hung, dead]

        await asyncio.wait_for(manager.broadcast("check_started", {"x": 1}), timeout=1.0)

        self.assertEqual(good.sent, [json.dumps({"type": "check_started", "payload": {"x": 1}})])
        self.assertNotIn(hung, manager.active)
        self.assertNotIn(dead, manager.active)
        self.assertIn(good, manager.active)
        good.close.assert_not_awaited()
        hung.close.assert_awaited_once_with(code=1011)
        dead.close.assert_awaited_once()


class _MockResponse:
    def __init__(self, status_code: int = 200, payload: dict | None = None) -> None:
        self.status_code = status_code
        self._payload = payload or {}
        self.request = httpx.Request("POST", "https://agent.test")

    def json(self) -> dict:
        return self._payload

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise httpx.HTTPStatusError(
                "error",
                request=self.request,
                response=httpx.Response(self.status_code, request=self.request),
            )


class _MockAsyncClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls: list[tuple[str, str, dict]] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    def _next(self):
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    async def get(self, url, **kwargs):
        self.calls.append(("get", url, kwargs))
        return self._next()

    async def post(self, url, **kwargs):
        self.calls.append(("post", url, kwargs))
        return self._next()

    async def delete(self, url, **kwargs):
        self.calls.append(("delete", url, kwargs))
        return self._next()


class AgentClientAtMostOnceTests(unittest.IsolatedAsyncioTestCase):
    def _timeout(self):
        return httpx.ReadTimeout("response lost after server executed", request=httpx.Request("POST", "https://agent.test"))

    async def _assert_no_retry(self, action) -> None:
        client_mock = _MockAsyncClient([self._timeout(), _MockResponse(200, {"ok": True})])
        with (
            patch("dockwatch.integrations.agent.httpx.AsyncClient", return_value=client_mock),
            patch("dockwatch.integrations.agent.asyncio.sleep", new=AsyncMock()) as sleep,
            self.assertRaises(AgentError),
        ):
            await action(AgentClient(base_url="http://agent.test", token="secret"))
        self.assertEqual(len(client_mock.calls), 1)
        sleep.assert_not_awaited()

    async def test_update_and_rollback_do_not_retry_after_read_timeout(self) -> None:
        await self._assert_no_retry(lambda c: c.update_container("abc", "nginx:1.2"))
        await self._assert_no_retry(lambda c: c.rollback_container("abc", "nginx:1.1"))

    async def test_restart_and_deletes_do_not_retry_after_read_timeout(self) -> None:
        await self._assert_no_retry(lambda c: c.restart_container("abc"))
        await self._assert_no_retry(lambda c: c.delete_container("abc"))
        await self._assert_no_retry(lambda c: c.delete_image("sha256:abc"))

    async def test_prune_still_retries_safe_read_timeout(self) -> None:
        client_mock = _MockAsyncClient([
            self._timeout(),
            _MockResponse(200, {"ok": True, "removed": [], "failed": [], "reclaimed_bytes": 0}),
        ])
        with (
            patch("dockwatch.integrations.agent.httpx.AsyncClient", return_value=client_mock),
            patch("dockwatch.integrations.agent.asyncio.sleep", new=AsyncMock()),
        ):
            payload = await AgentClient(base_url="http://agent.test", token="secret").prune_images()
        self.assertTrue(payload["ok"])
        self.assertEqual(len(client_mock.calls), 2)


class _PortainerResponse:
    def __init__(self, payload, status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code
        self.request = httpx.Request("GET", "https://portainer.test")

    def json(self):
        return self._payload

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise httpx.HTTPStatusError(
                "error",
                request=self.request,
                response=httpx.Response(self.status_code, request=self.request),
            )


class _PortainerClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls: list[tuple[str, dict | None]] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def get(self, url, headers=None, params=None):
        self.calls.append((url, params))
        return self.responses.pop(0)


class PortainerReliabilityTests(unittest.IsolatedAsyncioTestCase):
    async def test_find_stack_by_name_encodes_filter_as_json(self) -> None:
        mock = _PortainerClient([_PortainerResponse([{"Id": 7}])])
        with patch("dockwatch.integrations.portainer.httpx.AsyncClient", return_value=mock):
            stack = await PortainerClient(
                base_url="https://portainer.test", api_key="token"
            ).find_stack_by_name('my "quoted"\\stack')
        self.assertEqual(stack["Id"], 7)
        params = mock.calls[0][1]
        self.assertEqual(json.loads(params["filters"]), {"StackName": 'my "quoted"\\stack'})

    async def test_list_environments_skips_malformed_ids_and_optional_ints(self) -> None:
        mock = _PortainerClient([_PortainerResponse([
            {"Id": "bad", "Name": "broken"},
            {"Id": 2, "Name": "ok", "GroupId": "bad", "Status": "bad"},
        ])])
        with patch("dockwatch.integrations.portainer.httpx.AsyncClient", return_value=mock):
            envs = await PortainerClient(
                base_url="https://portainer.test", api_key="token"
            ).list_environments()
        self.assertEqual([(e.id, e.name, e.group_id, e.status) for e in envs], [(2, "ok", None, None)])


class AgentProtocolReliabilityTests(unittest.TestCase):
    def test_malformed_labels_and_bool_strings_do_not_crash_or_coerce_wrongly(self) -> None:
        restored = deserialize_container_info({
            "name": "x",
            "labels": ["not", "a", "mapping"],
            "watch_enabled": "false",
            "pinned_override": "true",
            "health_restart_override": "not-a-bool",
        })
        self.assertEqual(restored.labels, {})
        self.assertIs(restored.watch_enabled, False)
        self.assertIs(restored.pinned_override, True)
        self.assertIsNone(restored.health_restart_override)


def _setup_settings_client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    import dockwatch.config as config_module
    import dockwatch.db as db_module
    from dockwatch.api import deps as deps_module
    from dockwatch.api import rate_limit
    from dockwatch.api.app import create_app
    from dockwatch.api.routes import auth as auth_module

    rate_limit._buckets.clear()
    auth_module._failed_attempts.clear()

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
    config_module.save_config(config, config_path)

    store = db_module.ManifestStore()
    store.create_user("admin", config.auth.password_hash, "admin")
    deps_module._store = db_module.ManifestStore(path=db_path)

    client = TestClient(create_app())
    response = client.post("/api/auth/login", json={"username": "admin", "password": "correct-password"})
    assert response.status_code == 200
    return client, deps_module


def test_put_settings_rejected_validation_does_not_persist_store_flags(tmp_path, monkeypatch) -> None:
    client, deps_module = _setup_settings_client(tmp_path, monkeypatch)

    # Invalid notification URL must not leave the eager pinned/ignored writes behind.
    response = client.put(
        "/api/settings",
        json={"pinned": ["changed"], "ignored": ["also"], "webhook_url": "http://127.0.0.1:9999/hook"},
    )
    assert response.status_code == 422
    assert deps_module.get_store().get_pinned() == []
    assert deps_module.get_store().get_ignored() == []

    # A later deserialize error (short agent token) must roll back eager flag writes too.
    response = client.put(
        "/api/settings",
        json={
            "pinned": ["changed"],
            "auto_update": ["changed"],
            "agents": [{"name": "a", "url": "http://agent:8081", "token": "short"}],
        },
    )
    assert response.status_code == 422
    assert deps_module.get_store().get_pinned() == []
    assert deps_module.get_store().get_auto_update() == []

    # A valid save still persists normally.
    response = client.put("/api/settings", json={"pinned": ["web"]})
    assert response.status_code == 200
    assert deps_module.get_store().get_pinned() == ["web"]


class TrivyInflightReliabilityTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancelled_caller_does_not_drop_or_duplicate_inflight_scan(self) -> None:
        from dockwatch.api.routes import trivy as trivy_route

        started = asyncio.Event()
        release = asyncio.Event()
        calls = {"n": 0}

        async def fake_scan(image_ref, config):
            calls["n"] += 1
            started.set()
            await release.wait()
            return TrivyScanResult(image_ref=image_ref, findings=[])

        async def fake_discover(name, config):
            return SimpleNamespace(image_ref="image:latest")

        class FakeStore:
            def trivy_cache_get(self, *args, **kwargs):
                return None

            def trivy_cache_put(self, *args, **kwargs):
                return None

        config = SimpleNamespace(trivy=SimpleNamespace(enabled=True, cache_ttl_minutes=5))
        old_inflight = dict(trivy_route._inflight_scans)
        trivy_route._inflight_scans.clear()
        with (
            patch.object(trivy_route, "get_image_id", return_value="img1"),
            patch.object(trivy_route, "load_config", return_value=config),
            patch.object(trivy_route, "ManifestStore", return_value=FakeStore()),
            patch.object(trivy_route, "_discover_container", side_effect=fake_discover),
            patch.object(trivy_route, "scan_image", side_effect=fake_scan),
            patch.object(trivy_route.manager, "broadcast", new=AsyncMock()),
        ):
            try:
                first = asyncio.create_task(trivy_route.run_scan("web"))
                await asyncio.wait_for(started.wait(), timeout=1.0)
                first.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await first
                self.assertIn("img1", trivy_route._inflight_scans)
                self.assertEqual(calls["n"], 1)

                # Image lookup runs in a worker thread. One loop tick cannot
                # guarantee that the second caller has joined the shared scan.
                shared = trivy_route._inflight_scans["img1"]
                joined = asyncio.Event()
                shield = asyncio.shield

                def observe_join(task):
                    waiter = shield(task)
                    if task is shared:
                        joined.set()
                    return waiter

                with patch.object(asyncio, "shield", side_effect=observe_join):
                    second = asyncio.create_task(trivy_route.run_scan("web"))
                    await asyncio.wait_for(joined.wait(), timeout=2.0)
                self.assertEqual(calls["n"], 1, "second caller must share the in-flight scan")
                release.set()
                result = await asyncio.wait_for(second, timeout=1.0)
                self.assertTrue(result["ok"])
                self.assertEqual(calls["n"], 1)
                self.assertNotIn("img1", trivy_route._inflight_scans)
            finally:
                release.set()
                trivy_route._inflight_scans.clear()
                trivy_route._inflight_scans.update(old_inflight)


if __name__ == "__main__":
    unittest.main()
