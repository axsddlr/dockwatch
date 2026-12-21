"""Dockhand integration: update Dockhand-managed compose stacks through
Dockhand's own API so its stack files, env vars and secrets stay consistent."""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import quote

import httpx


class DockhandError(RuntimeError):
    """Raised when Dockhand configuration or API access fails."""


@dataclass(slots=True)
class DockhandEnvironment:
    id: int
    name: str


class DockhandClient:
    def __init__(
        self,
        *,
        base_url: str,
        api_token: str,
        timeout: float = 15.0,
        deploy_timeout: float = 120.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_token = api_token.strip()
        self.timeout = timeout
        self.deploy_timeout = deploy_timeout
        if not self.base_url:
            raise DockhandError("Dockhand URL is not configured")
        if not self.api_token:
            raise DockhandError("Dockhand API token is not configured")

    @property
    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.api_token}",
            "Accept": "application/json",
        }

    @staticmethod
    def _error_detail(response: httpx.Response) -> str:
        try:
            payload = response.json()
        except ValueError:
            return f"HTTP {response.status_code}"
        if isinstance(payload, dict):
            for key in ("error", "message"):
                value = payload.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
        return f"HTTP {response.status_code}"

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        json: dict | None = None,
        deploy: bool = False,
    ):
        timeout = self.deploy_timeout if deploy else self.timeout
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                response = await client.request(
                    method,
                    f"{self.base_url}{path}",
                    headers=self._headers,
                    params=params,
                    json=json,
                )
        except httpx.HTTPError as exc:
            raise DockhandError(f"Dockhand request failed: {exc}") from exc
        if response.status_code >= 400:
            raise DockhandError(
                f"Dockhand request failed ({response.status_code}): {self._error_detail(response)}"
            )
        try:
            return response.json()
        except ValueError as exc:
            raise DockhandError(f"Dockhand returned invalid JSON: {exc}") from exc

    async def list_environments(self) -> list[DockhandEnvironment]:
        payload = await self._request("GET", "/api/environments")
        if not isinstance(payload, list):
            raise DockhandError("Dockhand environments response was not a list")
        environments: list[DockhandEnvironment] = []
        for item in payload:
            if not isinstance(item, dict):
                continue
            raw_id = item.get("id")
            if raw_id is None:
                continue
            try:
                env_id = int(raw_id)
            except (TypeError, ValueError):
                continue
            environments.append(
                DockhandEnvironment(
                    id=env_id,
                    name=str(item.get("name") or f"Environment {env_id}"),
                )
            )
        return environments

    async def test_connection(self) -> list[DockhandEnvironment]:
        return await self.list_environments()

    async def list_stacks(self, environment_id: int) -> list[dict]:
        payload = await self._request("GET", "/api/stacks", params={"env": environment_id})
        if not isinstance(payload, list):
            raise DockhandError("Dockhand stacks response was not a list")
        return [item for item in payload if isinstance(item, dict)]

    async def find_stack_by_name(self, name: str, environment_id: int) -> dict | None:
        stacks = await self.list_stacks(environment_id)
        for stack in stacks:
            if str(stack.get("name", "")) == name:
                return stack
        return None

    async def get_stack_compose(self, name: str, environment_id: int) -> dict:
        payload = await self._request(
            "GET",
            f"/api/stacks/{quote(name, safe='')}/compose",
            params={"env": environment_id},
        )
        if not isinstance(payload, dict):
            raise DockhandError("Dockhand compose response was not an object")
        content = payload.get("content")
        if not isinstance(content, str):
            raise DockhandError(f"Dockhand stack '{name}' response was missing content")
        return payload

    async def save_stack_compose(
        self,
        name: str,
        environment_id: int,
        *,
        content: str,
        expected_hash: str,
    ) -> dict:
        if not isinstance(expected_hash, str) or not expected_hash.strip():
            raise DockhandError("Dockhand compose update requires a non-empty expected_hash")
        body: dict = {
            "content": content,
            "expectedHash": expected_hash,
            "restart": True,
            "pull": True,
        }
        payload = await self._request(
            "PUT",
            f"/api/stacks/{quote(name, safe='')}/compose",
            params={"env": environment_id},
            json=body,
            deploy=True,
        )
        if not isinstance(payload, dict):
            raise DockhandError("Dockhand compose save response was not an object")
        error = payload.get("error")
        if error:
            raise DockhandError(str(error))
        if payload.get("success") is not True:
            raise DockhandError("Dockhand stack redeploy did not report success")
        return payload
