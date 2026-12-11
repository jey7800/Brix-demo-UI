"""Service mode: the demo as a client of the Brix Collect REST API (``collect_url``).

Runs go through ``POST /v1/runs`` and their live events; the diagram is driven by the
same :class:`Tracker` as a run observed in-process, so the page cannot tell the
difference. The library lists ``GET /v1/documents`` and keeps a local copy of each file
it reads (the AI and the PDF viewer need one), fetched from the document's content URL.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Iterable
from datetime import datetime
from pathlib import Path
from typing import Any

from retrievr.events import Event

from brixdemo.collect_client import CollectClient, CollectError
from brixdemo.config import DemoConfig
from brixdemo.driver import FILED, Emit, Tracker
from brixdemo.library import LibDoc, issuer_name
from brixdemo.observe import AICall
from brixdemo.sheet import SiteRow

log = logging.getLogger("brixdemo.service")

# Retrievr events the service passes on as they are: the Tracker reads them as in-process.
RELAYED = ("health_alert", "recipe_rejected", "recipe_repaired", "site_degraded", "recipe_learned",
           "blocked", "unauthorized", "budget_exceeded", "llm_error")
OUTCOME_LABELS = {
    "learned": "Learned", "repaired": "Repaired", "ok": "Done", "degraded": "Degraded",
    "rejected": "Not validated", "blocked": "Blocked", "unauthorized": "Sign-in refused",
    "budget_exceeded": "Over budget", "no_recipe": "No recipe", "error": "Error",
}
ERROR_LABELS = {"login_failed": "Sign-in refused", "llm_unavailable": "AI unavailable"}


def full_period(period: str | None, fiscal_year: int | None) -> str | None:
    """Contract period (``Q3``, ``FY``... and ``fiscal_year``) -> the library's ``2025-Q3``."""
    if period and re.fullmatch(r"\d{4}(-\w+)?", period):
        return period  # already the long form
    if period and fiscal_year:
        return f"{fiscal_year}-{period}"
    return str(fiscal_year) if fiscal_year else None


class ServiceRunner:
    """Runs rows through the Brix Collect service, shown with a :class:`Tracker`."""

    def __init__(self, cfg: DemoConfig, emit: Emit, client: CollectClient, library: ServiceLibrary) -> None:
        self.cfg = cfg
        self._emit = emit
        self.client = client
        self.library = library

    def run(self, row: SiteRow, *, relearn: bool = False) -> dict[str, Any]:
        tracker = Tracker(row, self._emit, self.cfg.prices)
        started = time.monotonic()
        tracker.emit("run_start", name=row.name, private=row.private, source="live")
        tracker.start()
        if row.private:
            tracker.step("auth")
            relearn = False  # private portals run hand-written recipes only
        learn = relearn or (row.force_learn and not row.private)
        try:
            source = self._source(row)
            run = self.client.start_run(
                row.id,
                mode="learn" if learn else "auto",
                years=row.years or None,
                download=True,
                redownload=self.cfg.redownload and not row.private,
                llm_cache=not self.cfg.fresh_ai_on_learn,
            )
        except CollectError as exc:
            if exc.code == "source_not_found":
                return self._end(tracker, started, "No recipe", notes=f"no source '{row.id}' in Brix Collect")
            if exc.code == "run_in_progress":
                return self._end(tracker, started, "Error", notes="a run is already in progress on this source")
            return self._end(tracker, started, "Error", notes=str(exc)[:300])
        known_before = source.get("status") in ("learned", "degraded") and not learn
        final = self._follow(tracker, run["id"], learn, known_before)
        return self._finish(tracker, started, final)

    def _source(self, row: SiteRow) -> dict[str, Any]:
        """The row's source in Brix Collect: a public one is declared, or updated to the
        row's name, request and years. A private one must exist (portals are configured
        in the service)."""
        current = self.client.source(row.id)
        if row.private:
            if current is None:
                raise CollectError("source_not_found", row.id, 404)
            return current
        if current is None:
            return self.client.create_source(source_id=row.id, name=row.name, start_url=row.url,
                                             request=row.request or "documents", default_years=row.years or None)
        changes: dict[str, Any] = {}
        if row.name and current.get("name") != row.name:
            changes["name"] = row.name
        if row.request and current.get("request") != row.request:
            changes["request"] = row.request
        if row.years and current.get("default_years") != row.years:
            changes["default_years"] = row.years
        if current.get("start_url") and current["start_url"].rstrip("/") != row.url.rstrip("/"):
            log.warning("%s: Brix Collect knows it at another address (%s); that one is used",
                        row.id, current["start_url"])
        return self.client.update_source(row.id, **changes) if changes else current

    def _follow(self, tracker: Tracker, run_id: str, learn: bool, known_before: bool) -> dict[str, Any]:
        """Drive the tracker from the run's events; the final Run."""
        relearn = learn
        try:
            for event in self.client.events(run_id):
                kind = str(event.get("kind", ""))
                data = event.get("data") or {}
                if kind == "run_started":
                    performed = data.get("performed")
                    known = performed in ("replay", "check", "repair") if performed else known_before
                    tracker.known(known, relearn)
                elif kind == "run_finished":
                    return dict(data) if data.get("status") else self.client.run(run_id)
                elif "known" not in tracker.steps and kind not in ("run_queued", "step"):
                    tracker.known(known_before, relearn)  # a service that says nothing at start
                if kind == "pages":
                    tracker.on_pages(int(data.get("n") or 0))
                elif kind == "llm_call_started":
                    tracker.on_ai_start()
                elif kind == "llm_call":
                    tracker.on_ai_call(AICall(
                        str(data.get("step", "")), str(data.get("model", "")), bool(data.get("cached")),
                        int(data.get("input_tokens") or 0), int(data.get("output_tokens") or 0),
                    ))
                elif kind == "document":
                    status = str(data.get("status", ""))
                    tracker.on_document(int(data.get("index") or 0), int(data.get("total") or 0), status,
                                        self._label(tracker.row, data, status), str(data.get("reason") or ""))
                elif kind in RELAYED:
                    tracker.on_event(Event(kind, tracker.row.id, str(event.get("message") or ""), data))  # type: ignore[arg-type]
        except CollectError as exc:
            log.warning("events of %s not followed (%s): waiting for the end", run_id, exc)
        return self._wait(run_id)

    def _wait(self, run_id: str, timeout_s: float = 1800.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout_s
        while True:
            run = self.client.run(run_id)
            if run.get("status") in ("succeeded", "failed", "cancelled") or time.monotonic() > deadline:
                return run
            time.sleep(1.0)

    @staticmethod
    def _label(row: SiteRow, data: dict[str, Any], status: str) -> str:
        """A short card label (type and period), as the in-process mode reads it from the file name."""
        if row.private:
            return "Fund document"
        if status not in FILED:
            return "Document"
        kind = str(data.get("type") or "").replace("_", " ")
        period = full_period(data.get("period"), data.get("fiscal_year")) or ""
        text = " ".join(x for x in (kind, period.replace("-", " ")) if x) or str(data.get("title") or "")
        return (text[:1].upper() + text[1:])[:40] or "Document"

    def _finish(self, tracker: Tracker, started: float, run: dict[str, Any]) -> dict[str, Any]:
        if "known" not in tracker.steps:
            tracker.known(False, False)
        counts = run.get("counts") or {}
        error = run.get("error") or {}
        failed = "; ".join(p for p in tracker.rejected.split("; ") if "FAIL" in p)
        notes = "; ".join(x for x in [failed, str(error.get("message") or ""), *(run.get("warnings") or [])] if x)
        status, outcome = run.get("status"), run.get("outcome")
        if status == "cancelled":
            return self._end(tracker, started, "Cancelled", notes=notes, run=run)
        if status == "failed":
            label = ERROR_LABELS.get(str(error.get("code")), "Error")
            return self._end(tracker, started, label, notes=notes, run=run)
        label = OUTCOME_LABELS.get(str(outcome), "Error")
        files = int(counts.get("downloaded") or 0) + int(counts.get("already_known") or 0)
        if label in ("Done", "Learned", "Repaired") and counts.get("selected") and run.get("params", {}).get(
                "download", True) and files == 0:
            problems = int(counts.get("problems") or 0)
            why = f"{problems} document(s) could not be downloaded" if problems else ""
            return self._end(tracker, started, "Not downloaded", notes="; ".join(x for x in [why, notes] if x),
                             run=run)
        if label in ("Done", "Learned", "Repaired"):
            tracker.through("store")
        return self._end(tracker, started, label, notes=notes, run=run)

    def _end(self, tracker: Tracker, started: float, label: str, *, notes: str = "",
             run: dict[str, Any] | None = None) -> dict[str, Any]:
        counts = (run or {}).get("counts") or {}
        if label == "Learned":
            health_label = "New recipe"
        elif label == "Repaired":
            health_label = "Repaired"
        elif label == "Done":
            verdict = str((run or {}).get("health") or "ok")
            health_label = {"ok": "Good", "stale": "Good", "suspect": "Suspect"}.get(verdict, verdict.title())
        else:
            health_label = label
        res = {
            "status_label": label,
            "recipe_label": {"Learned": "Learned", "Repaired": "Repaired", "Done": "Known"}.get(label, ""),
            "found": int(counts["selected"]) if "selected" in counts else None,
            "files": int(counts.get("downloaded") or 0) + int(counts.get("already_known") or 0) if counts else None,
            "new": int(counts["downloaded"]) if "downloaded" in counts else None,
            "ai_calls": tracker.ai_calls,
            "tokens": tracker.tokens_in + tracker.tokens_out,
            "cost": round(tracker.cost, 6),
            "seconds": round(time.monotonic() - started, 1),
            "health_label": health_label,
            "at": datetime.now().strftime("%Y-%m-%d %H:%M"),
            "notes": notes[:400],
            "pages": tracker.pages,
        }
        if run is not None:
            res["run_id"] = run.get("id")
        tracker.emit("run_end", result=res)
        return res

    def files_dir(self, row: SiteRow) -> Path | None:
        """The row's files, copied from the service into the demo's folder."""
        folder = self.library.mirror_source(row.id)
        return folder if folder is not None and any(folder.rglob("*.*")) else None


class ServiceLibrary:
    """The library's documents from ``GET /v1/documents``; files copied on first use."""

    def __init__(self, client: CollectClient, folder: Path) -> None:
        self.client = client
        self.folder = folder
        self._names: dict[str, str] = {}

    def docs(self) -> list[LibDoc]:
        sources = {s["id"]: s for s in self.client.sources()}
        self._names = {k: str(v.get("name") or k) for k, v in sources.items()}
        docs = [self._doc(d, sources.get(str(d.get("source_id")), {})) for d in self.client.documents()]
        return sorted(docs, key=lambda d: (d.issuer_name.lower(), -(d.fiscal_year or 0), d.type, d.path.name))

    def _doc(self, d: dict[str, Any], source: dict[str, Any]) -> LibDoc:
        file = d.get("file") or {}
        prov = d.get("provenance") or {}
        issuer = str(d.get("source_id") or "")
        fy = d.get("fiscal_year") if isinstance(d.get("fiscal_year"), int) else None
        period = full_period(d.get("period"), fy)
        ext = "." + str(file.get("extension") or "bin").lstrip(".").lower()
        stem = "_".join(x for x in (str(d.get("type") or "document"), period or "undated",
                                    str(d.get("language") or "xx"), str(d["id"])[:8]) if x)
        path = self.folder / issuer / str(fy or "other") / f"{stem}{ext}"
        score = prov.get("score")
        return LibDoc(
            id=str(d["id"]), issuer=issuer, issuer_name=issuer_name(issuer, self._names), path=path,
            rel=path.relative_to(self.folder).as_posix(), private=source.get("kind") == "private",
            title=str(d.get("title") or "").strip(), type=str(d.get("type") or ""), period=period, fiscal_year=fy,
            language=d.get("language"), size=int(file.get("size") or 0), sha256=str(file.get("sha256") or ""),
            url=str(d.get("url") or ""), downloaded_at=str(prov.get("collected_at") or ""), date=d.get("date"),
            recipe=issuer, recipe_version=prov.get("recipe_version"),
            justification=str(prov.get("justification") or ""),
            score=score if isinstance(score, (int, float)) else None,
            content_type=str(file.get("content_type") or ""),
        )

    def names(self) -> dict[str, str]:
        return dict(self._names)

    def ensure(self, doc: LibDoc) -> LibDoc:
        """The document with its file on disk (fetched once; private documents never are)."""
        if doc.private:
            return doc
        if not doc.path.is_file() or (doc.size and doc.path.stat().st_size != doc.size):
            self.client.download(doc.id, doc.path)
        return doc

    def mirror(self, docs: Iterable[LibDoc]) -> int:
        """Fetch every missing public file; returns how many were fetched."""
        fetched = 0
        for doc in docs:
            if doc.private or doc.path.is_file():
                continue
            try:
                self.ensure(doc)
                fetched += 1
            except CollectError as exc:
                log.warning("file of %s not fetched: %s", doc.id, exc)
        return fetched

    def mirror_source(self, source_id: str) -> Path | None:
        docs = [d for d in self.docs() if d.issuer == source_id]
        if not docs:
            return None
        self.mirror(docs)
        return self.folder / source_id
