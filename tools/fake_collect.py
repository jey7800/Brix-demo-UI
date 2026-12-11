"""A stand-in Brix Collect service (REST contract v1.3) for testing the demo's service mode
without the real one: sources, runs with scripted live events, documents and their files.

    python tools/fake_collect.py              # http://127.0.0.1:8810, events paced like a real run
    python tools/fake_collect.py --fast       # no pauses

Then set ``collect_url = "http://127.0.0.1:8810"`` in demo.toml. Tests use :class:`FakeCollect`
directly through an httpx mock transport. Nothing here touches the network.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import threading
import time
from collections.abc import Iterator
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

CONTRACT = "1.3"
DOC_TYPES = [("annual_report", "FY", "Annual report"), ("quarterly_results", "Q3", "Third quarter results"),
             ("quarterly_results", "H1", "Half-year results"), ("presentation", "Q3", "Results presentation")]


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def tiny_pdf(text: str) -> bytes:
    """A valid one-page PDF showing ``text`` (enough for a PDF reader and pypdf)."""
    safe = re.sub(r"[()\\]", " ", text)
    stream = f"BT /F1 18 Tf 72 720 Td ({safe}) Tj ET".encode()
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
         b"/Resources << /Font << /F1 5 0 R >> >> >>"),
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{o:010d} 00000 n \n".encode() for o in offsets)
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


class FakeCollect:
    """In-memory service state and the contract's routes."""

    def __init__(self, *, pace: float = 0.0) -> None:
        self.pace = pace
        self.sources: dict[str, dict[str, Any]] = {}
        self.runs: dict[str, dict[str, Any]] = {}
        self.events: dict[str, list[dict[str, Any]]] = {}
        self.docs: dict[str, dict[str, Any]] = {}
        self.files: dict[str, bytes] = {}
        self.requests: list[tuple[str, str, dict[str, Any]]] = []
        self._lock = threading.Lock()

    # -- seeding -----------------------------------------------------------------------

    def add_private(self, source_id: str, name: str) -> None:
        self.sources[source_id] = self._source(source_id, name, None, "", kind="private", status="learned")

    @staticmethod
    def _source(sid: str, name: str, url: str | None, request: str, *, kind: str = "public",
                status: str = "new", years: list[int] | None = None) -> dict[str, Any]:
        return {"id": sid, "name": name, "kind": kind, "start_url": url, "request": request,
                "default_years": years or [], "status": status, "recipe": None, "health": None,
                "document_count": 0, "last_run": None, "created_at": _now(),
                "created_by": {"channel": "ui", "user": "demo", "agent_session": None}}

    # -- routing -----------------------------------------------------------------------

    def handle(self, method: str, url: str, body: bytes, headers: dict[str, str]
               ) -> tuple[int, dict[str, str], bytes | Iterator[bytes]]:
        parts = urlsplit(url)
        path, query = parts.path, {k: v[0] for k, v in parse_qs(parts.query).items()}
        payload = json.loads(body) if body else {}
        self.requests.append((method, path, payload))
        if headers.get("x-brix-channel", "api") not in ("ui", "api"):
            return self._problem(422, "validation_error", "X-Brix-Channel must be ui or api")
        if path == "/v1/info":
            return self._json({"service": "fake", "contract_version": CONTRACT, "retrievr": "-", "llm": True})
        if path == "/v1/sources" and method == "GET":
            return self._json({"items": sorted(self.sources.values(), key=lambda s: s["id"]), "next_cursor": None})
        if path == "/v1/sources" and method == "POST":
            sid = payload.get("id") or re.sub(r"[^a-z0-9]+", "-", payload["name"].lower()).strip("-")
            if sid in self.sources:
                return self._problem(409, "source_exists", sid)
            self.sources[sid] = self._source(sid, payload["name"], payload["start_url"], payload["request"],
                                             years=payload.get("default_years"))
            return self._json(self.sources[sid], 201)
        if m := re.fullmatch(r"/v1/sources/([\w-]+)", path):
            src = self.sources.get(m.group(1))
            if src is None:
                return self._problem(404, "source_not_found", f"no source {m.group(1)}")
            if method == "PATCH":
                src.update({k: v for k, v in payload.items() if k in ("name", "request", "default_years")})
            return self._json(src)
        if path == "/v1/runs" and method == "POST":
            return self._start(payload)
        if m := re.fullmatch(r"/v1/runs/([\w-]+)(/events)?", path):
            run = self.runs.get(m.group(1))
            if run is None:
                return self._problem(404, "run_not_found", m.group(1))
            if m.group(2):
                return 200, {"Content-Type": "text/event-stream"}, self._sse(run["id"], headers)
            return self._json(run)
        if path == "/v1/documents":
            items = [d for d in self.docs.values() if d["source_id"] == query.get("source_id", d["source_id"])]
            return self._json({"items": items, "next_cursor": None})
        if m := re.fullmatch(r"/v1/documents/(\w+)(/content)?", path):
            doc = self.docs.get(m.group(1))
            if doc is None:
                return self._problem(404, "document_not_found", m.group(1))
            if m.group(2):
                return 200, {"Content-Type": doc["file"]["content_type"]}, self.files[doc["id"]]
            return self._json(doc)
        return self._problem(404, "not_found", path)

    @staticmethod
    def _json(data: Any, status: int = 200) -> tuple[int, dict[str, str], bytes]:
        return status, {"Content-Type": "application/json"}, json.dumps(data).encode()

    @staticmethod
    def _problem(status: int, code: str, detail: str) -> tuple[int, dict[str, str], bytes]:
        body = {"type": f"https://brix/errors/{code.replace('_', '-')}", "title": code, "status": status,
                "code": code, "detail": detail}
        return status, {"Content-Type": "application/problem+json"}, json.dumps(body).encode()

    # -- runs --------------------------------------------------------------------------

    def _start(self, p: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
        src = self.sources.get(p.get("source_id", ""))
        if src is None:
            return self._problem(404, "source_not_found", str(p.get("source_id")))
        if src["kind"] == "private" and p.get("redownload"):
            return self._problem(422, "validation_error", "redownload is for public sources")
        if any(r["source_id"] == src["id"] and r["status"] in ("queued", "running") for r in self.runs.values()):
            return self._problem(409, "run_in_progress", "a run is active")
        rid = f"r-{len(self.runs) + 1:04d}"
        learn = p.get("mode") == "learn" or (p.get("mode", "auto") == "auto" and src["status"] == "new")
        run = {"id": rid, "source_id": src["id"], "mode": p.get("mode", "auto"), "performed": None,
               "params": {"years": p.get("years"), "request": p.get("request"), "download": p.get("download", True),
                          "redownload": bool(p.get("redownload")), "llm_cache": p.get("llm_cache", True)},
               "status": "queued", "outcome": None,
               "counts": {"listed": 0, "selected": 0, "downloaded": 0, "already_known": 0, "problems": 0},
               "llm": {"calls": 0, "cost_usd": 0.0, "input_tokens": 0, "output_tokens": 0},
               "health": None, "warnings": [], "error": None,
               "requested_by": {"channel": "ui", "user": "demo", "agent_session": None},
               "created_at": _now(), "started_at": None, "finished_at": None}
        self.runs[rid] = run
        self.events[rid] = []
        self._emit(rid, "run_queued", "queued")
        threading.Thread(target=self._script, args=(src, run, learn), daemon=True).start()
        return 202, {"Content-Type": "application/json", "Location": f"/v1/runs/{rid}"}, json.dumps(run).encode()

    def _emit(self, rid: str, kind: str, message: str = "", **data: Any) -> None:
        with self._lock:
            seq = len(self.events[rid]) + 1
            self.events[rid].append({"seq": seq, "run_id": rid, "at": _now(), "kind": kind,
                                     "message": message, "data": data})

    def _wait(self, factor: float = 1.0) -> None:
        if self.pace:
            time.sleep(self.pace * factor)

    def _script(self, src: dict[str, Any], run: dict[str, Any], learn: bool) -> None:
        rid, private = run["id"], src["kind"] == "private"
        run.update(status="running", started_at=_now(), performed="learn" if learn else "replay")
        self._emit(rid, "run_started", "started", performed=run["performed"])
        if private:
            self._emit(rid, "step", "login", step="login")
            self._wait(4)
        self._emit(rid, "step", "fetch", step="fetch")
        for n in range(1, 7):
            self._wait()
            self._emit(rid, "pages", "", n=n)
        llm = run["llm"]
        if learn and not private:
            for step, tin, tout in (("structure", 9000, 700), ("rules", 6000, 500), ("filter", 1200, 150)):
                self._emit(rid, "llm_call_started", step, step=step, model="small")
                self._wait(3)
                self._emit(rid, "llm_call", step, step=step, model="small", cached=False,
                           input_tokens=tin, output_tokens=tout, cost_usd=0.0)
                llm["calls"] += 1
                llm["input_tokens"] += tin
                llm["output_tokens"] += tout
            self._emit(rid, "recipe_learned", "recipe learned", documents=4)
        self._emit(rid, "step", "download", step="download")
        year = (run["params"]["years"] or [2025])[0]
        known = {d["id"] for d in self.docs.values() if d["source_id"] == src["id"]}
        counts = run["counts"]
        counts.update(listed=40, selected=len(DOC_TYPES))
        for i, (dtype, period, title) in enumerate(DOC_TYPES, 1):
            self._wait(1.5)
            full_title = f"{src['name']} {title} {year}"
            content = tiny_pdf(full_title)
            did = hashlib.sha256(content).hexdigest()[:16]
            again = did in known and not run["params"]["redownload"]
            status = "known_url" if again else "downloaded"
            counts["already_known" if again else "downloaded"] += 1
            self.files[did] = content
            self.docs[did] = {
                "id": did, "source_id": src["id"], "title": full_title, "type": dtype, "period": period,
                "fiscal_year": year, "date": f"{year}-10-30", "language": "en",
                "url": None if private else f"https://example.org/{src['id']}/{did}.pdf",
                "file": {"extension": "pdf", "content_type": "application/pdf", "size": len(content),
                         "sha256": hashlib.sha256(content).hexdigest()},
                "provenance": {"run_id": rid, "recipe_version": 1, "score": 1.0,
                               "justification": f"type={dtype} by title /results/",
                               "collected_at": _now()},
                "content_url": f"/v1/documents/{did}/content"}
            data: dict[str, Any] = {"index": i, "total": len(DOC_TYPES), "status": status}
            if not private:
                data.update(title=full_title, type=dtype, period=period, fiscal_year=year, reason=None)
            self._emit(rid, "document", status, **data)
        src.update(status="learned", health="ok", document_count=len([d for d in self.docs.values()
                                                                      if d["source_id"] == src["id"]]))
        run.update(status="succeeded", outcome="learned" if learn else "ok", health="ok", finished_at=_now())
        self._emit(rid, "run_finished", "succeeded", **run)

    def _sse(self, rid: str, headers: dict[str, str]) -> Iterator[bytes]:
        sent = int(headers.get("last-event-id") or 0)
        while True:
            with self._lock:
                new = self.events[rid][sent:]
            for event in new:
                sent = event["seq"]
                yield f"id: {sent}\nevent: {event['kind']}\ndata: {json.dumps(event)}\n\n".encode()
                if event["kind"] == "run_finished":
                    return
            time.sleep(0.02)


class _Handler(BaseHTTPRequestHandler):
    fake: FakeCollect

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _serve(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        headers = {k.lower(): v for k, v in self.headers.items()}
        status, out_headers, out = self.fake.handle(self.command, self.path, body, headers)
        self.send_response(status)
        for k, v in out_headers.items():
            self.send_header(k, v)
        if isinstance(out, bytes):
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        self.end_headers()
        try:
            for chunk in out:
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    do_GET = do_POST = do_PATCH = _serve


def main() -> None:
    parser = argparse.ArgumentParser(description="Stand-in Brix Collect service")
    parser.add_argument("--port", type=int, default=8810)
    parser.add_argument("--fast", action="store_true", help="no pauses between events")
    parser.add_argument("--private", default="", help="id:name of a private source to declare")
    args = parser.parse_args()
    fake = FakeCollect(pace=0.0 if args.fast else 0.4)
    if args.private:
        sid, _, name = args.private.partition(":")
        fake.add_private(sid, name or sid)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), type("H", (_Handler,), {"fake": fake}))
    server.daemon_threads = True
    print(f"fake Brix Collect on http://127.0.0.1:{args.port} (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
