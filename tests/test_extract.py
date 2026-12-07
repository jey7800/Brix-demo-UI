"""Offline tests of the structured extraction (the AI endpoint is an httpx mock)."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import httpx

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from brixdemo.ai import DocAI  # noqa: E402
from brixdemo.config import Prices  # noqa: E402
from brixdemo.extract import Extractor, JsonLines, parse_row, parse_table  # noqa: E402
from brixdemo.library import PDF, DocText, Source, TextStore, scan  # noqa: E402
from brixdemo.xlsx import read_sheets  # noqa: E402
from tests.test_library import _endpoint, _sse, _tree  # noqa: E402

TABLE = {"type": "table", "name": "Acme Q3 2025 KPIs", "title": "Acme key figures", "entity": "Acme",
         "columns": [{"label": "KPI", "kind": "label"}, {"label": "Q3 2025", "kind": "value"},
                     {"label": "Q3 2024", "kind": "number"}, {"label": "Change", "kind": "change"}]}
ROWS = [
    {"type": "row", "section": "Profitability", "cells": ["Net income", 1863, "1,665", "+11.9%"], "unit": "€ m",
     "page": "p. 3"},
    {"type": "row", "section": "Capital", "cells": ["CET1 ratio", 17.4, 17.6], "unit": "%", "page": "12"},
]


def test_json_lines_skip_chatter_and_read_pretty_answers() -> None:
    lines = JsonLines()
    text = "```jsonl\n" + "\n".join(json.dumps(o) for o in [TABLE, *ROWS]) + "\n```"
    got = [o for i in range(0, len(text), 7) for o in lines.feed(text[i:i + 7])] + lines.close()
    assert [o["type"] for o in got] == ["table", "row", "row"]
    pretty = JsonLines()
    pretty.feed(json.dumps({"table": TABLE, "rows": ROWS, "notes": ["n"]}, indent=2))
    assert [o["type"] for o in pretty.close()] == ["table", "row", "row", "end"]


def test_table_and_rows_are_normalised() -> None:
    doc = type("D", (), {"issuer_name": "Acme"})()
    t = parse_table(TABLE, doc)  # type: ignore[arg-type]
    assert t["name"] == "acme_q3_2025_kpis"
    assert [c["kind"] for c in t["columns"]] == ["label", "value", "value", "change"]
    r = parse_row(ROWS[0], t["columns"])
    assert r == {"section": "Profitability", "cells": ["Net income", 1863, 1665, "+11.9%"], "unit": "€ m", "page": "3"}
    short = parse_row(ROWS[1], t["columns"])
    assert short is not None and short["cells"][-1] is None
    assert parse_row({"cells": [None, 1]}, t["columns"]) is None


def test_extraction_streams_is_kept_replays_and_exports(tmp_path: Path) -> None:
    out = _tree(tmp_path)
    doc = scan([Source(out)], {})[0]
    texts = TextStore(tmp_path / "cache" / "text")
    texts._memo[doc.key] = DocText(PDF, ["Net income was EUR 1,863 m."], ["1"])
    calls: list[dict[str, Any]] = []
    answer = "\n".join(json.dumps(o) for o in [TABLE, *ROWS, {"type": "end", "notes": ["As reported"]}])

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        pieces = [answer[i:i + 40] for i in range(0, len(answer), 40)]
        return httpx.Response(200, content=_sse(*pieces), headers={"content-type": "text/event-stream"})

    ai = DocAI(folder=tmp_path / "cache", texts=texts, endpoint=lambda: _endpoint(handler), prices=Prices(),
               ai_name="AI", max_chars=10_000)
    ex = Extractor(ai)
    events = list(ex.run(doc))
    kinds = [e["type"] for e in events]
    assert kinds == ["start", "table", "row", "row", "notes", "done"], kinds
    assert "JSON Lines" in calls[0]["messages"][1]["content"] and ex.has(doc)
    replay = list(ex.run(doc, offline=True))
    assert [e["type"] for e in replay] == kinds and replay[-1]["cached"] and len(calls) == 1
    name, data = ex.workbook(doc) or ("", b"")
    assert name == "acme_q3_2025_kpis.xlsx"
    (_, rows), (_, lineage) = read_sheets(data)
    assert rows[0][:2] == ["Section", "KPI"] and rows[1][2] == 1863 and rows[1][-1] == 3
    assert any(r[:1] == ["Extracted by"] for r in lineage)


def test_failed_extraction_falls_back_to_the_kept_table(tmp_path: Path) -> None:
    out = _tree(tmp_path)
    doc = scan([Source(out)], {})[0]
    texts = TextStore(tmp_path / "cache" / "text")
    texts._memo[doc.key] = DocText(PDF, ["x"], ["1"])
    ok = [True]

    def handler(request: httpx.Request) -> httpx.Response:
        if not ok[0]:
            return httpx.Response(500, json={"error": "down"})
        body = "\n".join(json.dumps(o) for o in [TABLE, *ROWS])
        return httpx.Response(200, content=_sse(body), headers={"content-type": "text/event-stream"})

    ai = DocAI(folder=tmp_path / "cache", texts=texts, endpoint=lambda: _endpoint(handler), prices=Prices(),
               ai_name="AI", max_chars=10_000)
    ex = Extractor(ai)
    assert list(ex.run(doc))[-1]["type"] == "done"
    ok[0] = False
    again = list(ex.run(doc, refresh=True))
    assert any(e.get("replay") == "fallback" for e in again) and again[-1]["cached"]
    nothing = list(Extractor(ai).run(scan([Source(out)], {})[1], offline=True))
    assert nothing[-1]["type"] == "error"
