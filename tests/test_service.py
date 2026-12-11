"""Service mode against a stand-in Brix Collect (tools/fake_collect.py): no network."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import httpx
import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

from fake_collect import FakeCollect  # noqa: E402

from brixdemo.adapter import AdapterError, load_adapter  # noqa: E402
from brixdemo.collect_client import CollectClient, CollectError, _sse  # noqa: E402
from brixdemo.config import DemoConfig  # noqa: E402
from brixdemo.service import ServiceLibrary, ServiceRunner, full_period  # noqa: E402
from brixdemo.sheet import SiteRow  # noqa: E402


def _client(fake: FakeCollect) -> CollectClient:
    def handler(request: httpx.Request) -> httpx.Response:
        headers = {k.lower(): v for k, v in request.headers.items()}
        status, out_headers, body = fake.handle(request.method, str(request.url), request.content, headers)
        return httpx.Response(status, headers=out_headers, content=body)

    return CollectClient("http://127.0.0.1:8810", transport=httpx.MockTransport(handler))


def _setup(tmp_path: Path, **cfg: Any) -> tuple[FakeCollect, ServiceRunner, list[dict[str, Any]]]:
    fake = FakeCollect()
    client = _client(fake)
    config = DemoConfig(root=tmp_path).resolved()
    for key, value in cfg.items():
        setattr(config, key, value)
    out: list[dict[str, Any]] = []
    return fake, ServiceRunner(config, out.append, client, ServiceLibrary(client, tmp_path / "mirror")), out


ROW = SiteRow("acme", "Acme", "https://acme.example/investors", False, [2025], "annual and quarterly results",
              False, 2)


def steps(out: list[dict[str, Any]]) -> list[str]:
    return [e["step"] for e in out if e["type"] == "step"]


def test_first_run_declares_the_source_and_animates_the_learning(tmp_path: Path) -> None:
    fake, runner, out = _setup(tmp_path)
    result = runner.run(ROW)

    assert fake.sources["acme"]["start_url"] == ROW.url and fake.sources["acme"]["request"] == ROW.request
    posted = next(p for m, path, p in fake.requests if (m, path) == ("POST", "/v1/runs"))
    assert posted == {"source_id": "acme", "mode": "auto", "years": [2025], "download": True,
                      "redownload": True, "llm_cache": False}
    assert steps(out) == ["site", "access", "known", "learn", "read", "health", "classify", "download", "store"]
    assert [e["n"] for e in out if e["type"] == "pages"] == [1, 2, 3, 4, 5, 6]
    ai = [e for e in out if e["type"] in ("ai_start", "ai_end")]
    assert [e["type"] for e in ai] == ["ai_start", "ai_end"] * 3
    docs = [e for e in out if e["type"] == "doc"]
    assert [d["label"] for d in docs][:2] == ["Annual report 2025 FY", "Quarterly results 2025 Q3"]
    assert result["status_label"] == "Learned" and result["health_label"] == "New recipe"
    assert (result["found"], result["files"], result["new"], result["ai_calls"]) == (4, 4, 4, 3)
    assert result["tokens"] == 9000 + 700 + 6000 + 500 + 1200 + 150 and result["cost"] > 0
    assert out[-1]["type"] == "run_end" and out[-1]["result"] == result


def test_second_run_replays_and_updates_the_row(tmp_path: Path) -> None:
    fake, runner, _out = _setup(tmp_path, redownload=False)
    runner.run(ROW)
    out: list[dict[str, Any]] = []
    runner._emit = out.append
    changed = SiteRow(**{**ROW.to_json(), "request": "annual reports only"})
    result = runner.run(changed)
    assert fake.sources["acme"]["request"] == "annual reports only"  # PATCHed from the row
    assert steps(out)[:4] == ["site", "access", "known", "replay"]
    assert not [e for e in out if e["type"] == "ai_start"]
    assert result["status_label"] == "Done" and result["health_label"] == "Good"
    assert (result["files"], result["new"]) == (4, 0)


def test_relearn_asks_for_a_learn(tmp_path: Path) -> None:
    fake, runner, _ = _setup(tmp_path)
    runner.run(ROW)
    runner.run(ROW, relearn=True)
    modes = [p["mode"] for m, path, p in fake.requests if (m, path) == ("POST", "/v1/runs")]
    assert modes == ["auto", "learn"]


def test_private_row_needs_a_configured_portal_and_never_shows_titles(tmp_path: Path) -> None:
    fake, runner, out = _setup(tmp_path)
    row = SiteRow("fund-portal", "Fund portal", "https://portal.example", True, [2025], "", False, 3)
    missing = runner.run(row)
    assert missing["status_label"] == "No recipe"
    fake.add_private("fund-portal", "Fund portal")
    out.clear()
    result = runner.run(row)
    posted = [p for m, path, p in fake.requests if (m, path) == ("POST", "/v1/runs")][-1]
    assert posted["redownload"] is False and posted["mode"] == "auto"
    assert "auth" in steps(out)
    assert {d["label"] for d in out if d["type"] == "doc"} == {"Fund document"}
    assert result["status_label"] == "Done"


def test_errors_of_the_service_end_the_row_cleanly(tmp_path: Path) -> None:
    _fake, runner, _ = _setup(tmp_path)
    runner.client = CollectClient("http://127.0.0.1:9", transport=httpx.MockTransport(
        lambda r: (_ for _ in ()).throw(httpx.ConnectError("refused", request=r))))
    result = runner.run(ROW)
    assert result["status_label"] == "Error" and "service_unreachable" in result["notes"]


def test_library_lists_documents_and_copies_files_on_use(tmp_path: Path) -> None:
    fake, runner, _out = _setup(tmp_path)
    runner.run(ROW)
    lib = runner.library
    docs = lib.docs()
    assert len(docs) == 4 and {d.issuer_name for d in docs} == {"Acme"}
    annual = next(d for d in docs if d.type == "annual_report")
    assert annual.period == "2025-FY" and annual.fiscal_year == 2025 and not annual.path.exists()
    lib.ensure(annual)
    assert annual.path.read_bytes() == fake.files[annual.id]
    assert annual.path.is_relative_to(tmp_path / "mirror" / "acme" / "2025")
    assert lib.mirror(docs) == 3 and lib.mirror(docs) == 0
    assert runner.files_dir(ROW) == tmp_path / "mirror" / "acme"


def test_private_documents_are_never_copied(tmp_path: Path) -> None:
    fake, runner, _out = _setup(tmp_path)
    fake.add_private("fund-portal", "Fund portal")
    runner.run(SiteRow("fund-portal", "Fund portal", "", True, [2025], "", False, 3))
    docs = runner.library.docs()
    assert docs and all(d.private for d in docs)
    assert runner.library.mirror(docs) == 0 and not any(d.path.exists() for d in docs)


def test_problem_details_become_collect_errors(tmp_path: Path) -> None:
    fake = FakeCollect()
    client = _client(fake)
    with pytest.raises(CollectError) as err:
        client.run("r-missing")
    assert (err.value.code, err.value.status) == ("run_not_found", 404)
    assert client.source("nobody") is None


def test_sse_parsing() -> None:
    lines = [": keep-alive", "", "id: 3", "event: pages", 'data: {"seq": 3, "kind": "pages", "data": {"n": 2}}',
             "", "id: 4", "event: step", 'data: {"step": "fetch"}', ""]
    events = list(_sse(iter(lines)))
    assert events[0]["kind"] == "pages" and events[0]["data"] == {"n": 2}
    assert events[1] == {"seq": 4, "kind": "step", "message": "", "data": {"step": "fetch"}}


def test_full_period() -> None:
    assert full_period("Q3", 2025) == "2025-Q3"
    assert full_period(None, 2025) == "2025"
    assert full_period("2024-FY", 2024) == "2024-FY"
    assert full_period(None, None) is None


class _AiOnly:
    def llm_transport(self) -> None:
        return None


def make_ai_only() -> _AiOnly:
    return _AiOnly()


def test_service_mode_accepts_an_adapter_that_only_gives_the_ai() -> None:
    spec = f"{__name__}:make_ai_only"
    assert isinstance(load_adapter(spec, service=True), _AiOnly)
    with pytest.raises(AdapterError, match="open_session, close_session"):
        load_adapter(spec)
