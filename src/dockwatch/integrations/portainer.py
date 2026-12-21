"""Portainer integration: read-only discovery plus a small set of write actions
(currently just container restart) proxied through Portainer's Docker API."""

from __future__ import annotations

import json
from dataclasses import dataclass

import httpx


class PortainerError(RuntimeError):
    """Raised when Portainer configuration or API access fails."""


@dataclass(slots=True)
class PortainerEnvironment:
    id: int
    name: str
    url: str | None = None
    group_id: int | None = None
    status: int | None = None


class PortainerClient:
    def __init__(
        self, *, base_url: str, api_key: str, timeout: float = 15.0, deploy_timeout: float = 120.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key.strip()
        self.timeout = timeout
        # Stack create/update block on Portainer's synchronous compose pull +
        # recreate, which routinely exceeds the short per-call timeout for
        # non-trivial images -- even though the deploy succeeds server-side.
        self.deploy_timeout = deploy_timeout
        if not self.base_url:
            raise PortainerError("portainer URL is not configured")
        if not self.api_key:
            raise PortainerError("portainer API key is not configured")

    @property
    def _headers(self) -> dict[str, str]:
        return {"X-API-Key": self.api_key}

    async def list_environments(self) -> list[PortainerEnvironment]:
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(f"{self.base_url}/api/endpoints", headers=self._headers)
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(f"portainer environments request failed: {exc}") from exc
        try:
            payload = response.json()
        except ValueError as exc:
            raise PortainerError(f"portainer returned invalid JSON: {exc}") from exc
        if not isinstance(payload, list):
            raise PortainerError("portainer environments response was not a list")
        environments: list[PortainerEnvironment] = []
        for item in payload:
            if not isinstance(item, dict):
                continue
            raw_id = item.get("Id")
            if raw_id is None:
                continue
            try:
                env_id = int(raw_id)
            except (TypeError, ValueError):
                continue
            try:
                group_id = int(item["GroupId"]) if item.get("GroupId") is not None else None
            except (TypeError, ValueError):
                group_id = None
            try:
                status = int(item["Status"]) if item.get("Status") is not None else None
            except (TypeError, ValueError):
                status = None
            environments.append(
                PortainerEnvironment(
                    id=env_id,
                    name=str(item.get("Name") or f"Environment {env_id}"),
                    url=str(item.get("URL")) if item.get("URL") else None,
                    group_id=group_id,
                    status=status,
                )
            )
        return environments

    async def list_containers(self, endpoint_id: int) -> list[dict]:
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(
                    f"{self.base_url}/api/endpoints/{endpoint_id}/docker/containers/json",
                    headers=self._headers,
                    params={"all": "true"},
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(
                f"portainer containers request failed for environment {endpoint_id}: {exc}"
            ) from exc
        try:
            payload = response.json()
        except ValueError as exc:
            raise PortainerError(f"portainer returned invalid JSON: {exc}") from exc
        if not isinstance(payload, list):
            raise PortainerError("portainer containers response was not a list")
        return [item for item in payload if isinstance(item, dict)]

    async def list_images(self, endpoint_id: int) -> list[dict]:
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(
                    f"{self.base_url}/api/endpoints/{endpoint_id}/docker/images/json",
                    headers=self._headers,
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(
                f"portainer images request failed for environment {endpoint_id}: {exc}"
            ) from exc
        try:
            payload = response.json()
        except ValueError as exc:
            raise PortainerError(f"portainer returned invalid JSON: {exc}") from exc
        if not isinstance(payload, list):
            raise PortainerError("portainer images response was not a list")
        return [item for item in payload if isinstance(item, dict)]

    async def test_connection(self) -> list[PortainerEnvironment]:
        return await self.list_environments()

    async def restart_container(self, endpoint_id: int, container_id: str) -> None:
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.post(
                    f"{self.base_url}/api/endpoints/{endpoint_id}/docker/containers/{container_id}/restart",
                    headers=self._headers,
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(
                f"portainer restart request failed for container {container_id} on environment {endpoint_id}: {exc}"
            ) from exc

    async def delete_container(self, endpoint_id: int, container_id: str, *, force: bool = False) -> None:
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.delete(
                    f"{self.base_url}/api/endpoints/{endpoint_id}/docker/containers/{container_id}",
                    headers=self._headers,
                    params={"force": "true" if force else "false"},
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(
                f"portainer delete request failed for container {container_id} on environment {endpoint_id}: {exc}"
            ) from exc

    async def delete_image(self, endpoint_id: int, image_id: str, *, force: bool = False) -> None:
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.delete(
                    f"{self.base_url}/api/endpoints/{endpoint_id}/docker/images/{image_id}",
                    headers=self._headers,
                    params={"force": "true" if force else "false"},
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(
                f"portainer delete request failed for image {image_id} on environment {endpoint_id}: {exc}"
            ) from exc

    async def find_stack_by_name(self, name: str) -> dict | None:
        """Look up a Portainer stack by its compose project name. Returns the
        raw stack dict (has Id, EndpointId) or None if no stack matches."""
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(
                    f"{self.base_url}/api/stacks",
                    headers=self._headers,
                    params={"filters": json.dumps({"StackName": name}, separators=(",", ":"))},
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(f"portainer stack lookup failed for '{name}': {exc}") from exc
        try:
            payload = response.json()
        except ValueError as exc:
            raise PortainerError(f"portainer returned invalid JSON: {exc}") from exc
        if not isinstance(payload, list) or not payload:
            return None
        return payload[0]

    async def get_stack_file(self, stack_id: int) -> str:
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(
                    f"{self.base_url}/api/stacks/{stack_id}/file",
                    headers=self._headers,
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(f"portainer stack file request failed for stack {stack_id}: {exc}") from exc
        try:
            payload = response.json()
        except ValueError as exc:
            raise PortainerError(f"portainer returned invalid JSON: {exc}") from exc
        content = payload.get("StackFileContent") if isinstance(payload, dict) else None
        if not isinstance(content, str):
            raise PortainerError(f"portainer stack {stack_id} file response was missing StackFileContent")
        return content

    async def create_stack(
        self, *, name: str, stack_file_content: str, env: list[dict] | None = None, endpoint_id: int,
    ) -> dict:
        """Create a new Portainer stack from compose content via the
        standalone string endpoint."""
        try:
            async with httpx.AsyncClient(timeout=self.deploy_timeout) as client:
                response = await client.post(
                    f"{self.base_url}/api/stacks/create/standalone/string",
                    headers=self._headers,
                    params={"endpointId": endpoint_id},
                    json={
                        "name": name,
                        "stackFileContent": stack_file_content,
                        "env": env or [],
                    },
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(f"portainer stack creation failed for '{name}': {exc}") from exc
        try:
            return response.json()
        except ValueError as exc:
            raise PortainerError(f"portainer returned invalid JSON: {exc}") from exc

    async def update_stack(
        self, stack_id: int, endpoint_id: int, *, stack_file_content: str, env: list[dict] | None = None,
    ) -> None:
        """Redeploy a stack with new compose content, pulling any updated
        images. Portainer recreates whichever containers changed."""
        try:
            async with httpx.AsyncClient(timeout=self.deploy_timeout) as client:
                response = await client.put(
                    f"{self.base_url}/api/stacks/{stack_id}",
                    headers=self._headers,
                    params={"endpointId": endpoint_id},
                    json={
                        "stackFileContent": stack_file_content,
                        "env": env or [],
                        "prune": True,
                        "pullImage": True,
                    },
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise PortainerError(f"portainer stack update failed for stack {stack_id}: {exc}") from exc
