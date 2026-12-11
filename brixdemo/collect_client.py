"""A small client of the Brix Collect REST API (contract v1.3): sources, runs, their live
events (Server-Sent Events) and the documents collected.

The demo calls it as an interface (``X-Brix-Channel: ui``). The service runs on the same
machine: environment proxies are ignored (a corporate proxy must never see these calls).
"""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx

log = logging.getLogger("brixdemo.collect")
FINISHED = ("succeeded", "failed", "cancelled")


class CollectError(RuntimeError):
    """An error answer of the service (Problem Details), or the service out of reach."""

    def __init__(self, code: str, detail: str, status: int = 0) -> None:
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code
        self.detail = detail
        self.status = status


class CollectClient:
    def __init__(self, base_url: str, *, transport: httpx.BaseTransport | None = None,
                 timeout: float = 30.0) -> None:
        self.base_url = base_url.rstrip("/")
        self._http = httpx.Client(
            base_url=self.base_url,
            headers={"X-Brix-Channel": "ui", "Accept": "application/json"},
            timeout=timeout,
            trust_env=False,
            transport=transport,
        )

    def close(self) -> None:
        self._http.close()

    # -- plumbing ----------------------------------------------------------------------

    def _call(self, method: str, path: str, **kwargs: Any) -> Any:
        try:
            response = self._http.request(method, path, **kwargs)
        except httpx.HTTPError as exc:
            raise CollectError("service_unreachable", f"Brix Collect at {self.base_url}: {exc}") from exc
        if response.status_code >= 400:
            raise _problem(response)
        return response.json() if response.content else None

    def _pages(self, path: str, params: dict[str, Any]) -> Iterator[dict[str, Any]]:
        cursor: str | None = None
        while True:
            query = {k: v for k, v in params.items() if v is not None}
            query["limit"] = 100
            if cursor:
                query["cursor"] = cursor
            page = self._call("GET", path, params=query)
            yield from page.get("items", [])
            cursor = page.get("next_cursor")
            if not cursor:
                return

    # -- service -----------------------------------------------------------------------

    def info(self) -> dict[str, Any]:
        return dict(self._call("GET", "/v1/info"))

    # -- sources -----------------------------------------------------------------------

    def sources(self) -> list[dict[str, Any]]:
        return list(self._pages("/v1/sources", {}))

    def source(self, source_id: str) -> dict[str, Any] | None:
        try:
            return dict(self._call("GET", f"/v1/sources/{source_id}"))
        except CollectError as exc:
            if exc.code == "source_not_found":
                return None
            raise

    def create_source(self, *, source_id: str, name: str, start_url: str, request: str,
                      default_years: list[int] | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"id": source_id, "name": name, "start_url": start_url, "request": request}
        if default_years:
            body["default_years"] = default_years
        return dict(self._call("POST", "/v1/sources", json=body))

    def update_source(self, source_id: str, **fields: Any) -> dict[str, Any]:
        return dict(self._call("PATCH", f"/v1/sources/{source_id}", json=fields))

    # -- runs --------------------------------------------------------------------------

    def start_run(self, source_id: str, **params: Any) -> dict[str, Any]:
        body = {"source_id": source_id, **{k: v for k, v in params.items() if v is not None}}
        return dict(self._call("POST", "/v1/runs", json=body))

    def run(self, run_id: str) -> dict[str, Any]:
        return dict(self._call("GET", f"/v1/runs/{run_id}"))

    def events(self, run_id: str, *, retries: int = 3) -> Iterator[dict[str, Any]]:
        """The run's events in order, live, until ``run_finished``. A broken stream is
        resumed after the last event received (``Last-Event-ID``)."""
        last = 0
        failures = 0
        while True:
            headers = {"Accept": "text/event-stream"}
            if last:
                headers["Last-Event-ID"] = str(last)
            try:
                with self._http.stream("GET", f"/v1/runs/{run_id}/events", headers=headers,
                                       timeout=httpx.Timeout(30.0, read=60.0)) as response:
                    if response.status_code >= 400:
                        response.read()
                        raise _problem(response)
                    for event in _sse(response.iter_lines()):
                        last = max(last, int(event.get("seq") or 0))
                        failures = 0
                        yield event
                        if event.get("kind") == "run_finished":
                            return
            except httpx.HTTPError as exc:
                failures += 1
                if failures > retries:
                    raise CollectError("service_unreachable", f"event stream of {run_id}: {exc}") from exc
                log.warning("event stream of %s broken (%s): resuming after %d", run_id, exc, last)
                time.sleep(0.5 * failures)
                continue
            # The stream ended without run_finished: the run is over, or the service stopped.
            if self.run(run_id).get("status") in FINISHED:
                return
            failures += 1
            if failures > retries:
                raise CollectError("service_unreachable", f"event stream of {run_id} ended early")

    # -- documents ---------------------------------------------------------------------

    def documents(self, source_id: str | None = None) -> list[dict[str, Any]]:
        return list(self._pages("/v1/documents", {"source_id": source_id}))

    def download(self, document_id: str, dest: Path) -> Path:
        """Save the document's file at ``dest`` (written next to it, then renamed)."""
        dest.parent.mkdir(parents=True, exist_ok=True)
        part = dest.with_name(dest.name + ".part")
        try:
            with self._http.stream("GET", f"/v1/documents/{document_id}/content",
                                   headers={"Accept": "*/*"}) as response:
                if response.status_code >= 400:
                    response.read()
                    raise _problem(response)
                with part.open("wb") as fh:
                    for chunk in response.iter_bytes():
                        fh.write(chunk)
        except httpx.HTTPError as exc:
            part.unlink(missing_ok=True)
            raise CollectError("service_unreachable", f"content of {document_id}: {exc}") from exc
        part.replace(dest)
        return dest


def _problem(response: httpx.Response) -> CollectError:
    try:
        body = response.json()
    except ValueError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    code = str(body.get("code") or f"http_{response.status_code}")
    detail = str(body.get("detail") or body.get("title") or response.reason_phrase or "")
    return CollectError(code, detail, response.status_code)


def _sse(lines: Iterator[str]) -> Iterator[dict[str, Any]]:
    """Server-Sent Events: ``data:`` lines up to a blank line make one event; comments
    (``: keep-alive``) are skipped. The data is the whole event (``seq``, ``kind``,
    ``message``, ``data``); a payload without them is wrapped with the ``id`` and
    ``event`` fields of the message."""
    data: list[str] = []
    fields: dict[str, str] = {}
    for line in lines:
        if line == "":
            if data:
                try:
                    payload = json.loads("\n".join(data))
                except ValueError:
                    log.warning("unreadable event skipped")
                else:
                    if isinstance(payload, dict) and "kind" in payload and "seq" in payload:
                        yield payload
                    elif "event" in fields:
                        seq = int(fields["id"]) if fields.get("id", "").isdigit() else 0
                        yield {"seq": seq, "kind": fields["event"], "message": "",
                               "data": payload if isinstance(payload, dict) else {}}
            data, fields = [], {}
            continue
        if line.startswith(":"):
            continue
        name, _, value = line.partition(":")
        value = value.removeprefix(" ")
        if name == "data":
            data.append(value)
        elif name in ("id", "event"):
            fields[name] = value
