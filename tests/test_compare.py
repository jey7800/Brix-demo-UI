"""Offline tests of "What changed" (the AI endpoint is an httpx mock)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from brixdemo.ai import DocAI  # noqa: E402
from brixdemo.compare import Comparer, change, latest, period_key, previous, resolve, unit_scale  # noqa: E402
from brixdemo.config import Prices  # noqa: E402
from brixdemo.extract import EXTRACT_VERSION, Extractor  # noqa: E402
from brixdemo.library import LibDoc, Source, TextStore, scan  # noqa: E402
from tests.test_library import _endpoint, _sse, _tree  # noqa: E402

COLS = [{"label": "KPI", "kind": "label"}, {"label": "Q4 2025", "kind": "value"}, {"label": "Q4 2024", "kind": "value"},
        {"label": "Change", "kind": "change"}]
CUR = {"v": EXTRACT_VERSION, "table": {"name": "cur", "title": "t", "period": "Q4 2025", "columns": COLS}, "rows": [
    {"section": "Profitability", "cells": ["Net income", 1634, 2149, "-24%"], "unit": "€ m", "page": "7"},
    {"section": "Profitability", "cells": ["Operating expenses", -5917, -5863, "+1%"], "unit": "€ m", "page": "7"},
    {"section": "Capital", "cells": ["CET1 ratio", 17.6, 17.2, "+0.4 pt"], "unit": "%", "page": "12"},
    {"section": "Activity", "cells": ["Loans", 1.3, 1.2, None], "unit": "€ bn", "page": "9"},
]}
PREV = {"v": EXTRACT_VERSION, "table": {"name": "prev", "title": "t", "period": "Q3 2025", "columns": COLS[:3]}, "rows": [
    {"section": "Results", "cells": ["Net income, group share", 2316, 1900], "unit": "€ m", "page": "5"},
    {"section": "Results", "cells": ["Operating expenses", -5787, -5600], "unit": "€ m", "page": "5"},
    {"section": "Capital", "cells": ["CET1", 17.4, 17.0], "unit": "%", "page": "10"},
    {"section": "Activity", "cells": ["Loans", 1250, 1100], "unit": "€ m", "page": "8"},
]}
PAIRS = [
    {"type": "pair", "kpi": "Net income", "section": "Profitability", "cur": {"row": 0, "col": 1},
     "prev": {"row": 0, "col": 1}, "good": "up", "value": 999999},
    {"type": "pair", "kpi": "Operating expenses", "cur": [1, 1], "prev": "r1 c1", "good": "down"},
    {"type": "pair", "kpi": "CET1 ratio", "cur": {"row": 2, "col": 1}, "prev": {"row": 2, "col": 1}, "good": "up"},
    {"type": "pair", "kpi": "Loans", "cur": {"row": 3, "col": 1}, "prev": {"row": 3, "col": 1}, "good": ""},
    {"type": "pair", "kpi": "Twice", "cur": {"row": 0, "col": 1}, "prev": {"row": 0, "col": 2}},  # same cell again
    {"type": "pair", "kpi": "A change column", "cur": {"row": 0, "col": 3}, "prev": {"row": 0, "col": 1}},
    {"type": "pair", "kpi": "Out of range", "cur": {"row": 40, "col": 1}, "prev": {"row": 0, "col": 1}},
    {"type": "end", "cur_period": "Q4 2025", "prev_period": "Q3 2025"},
]
BRIEF = {"headline": "Net income fell 29.4 % to €1,634 m [p. 7].", "points": ["Costs rose 2.2 % [p. 7]."],
         "watch": "Cost of risk."}


def test_changes_are_computed_by_code() -> None:
    assert unit_scale("€ bn") == ("€", 1e9) and unit_scale("in millions of euros") == ("€", 1e6)
    assert unit_scale("EUR m")[0] == unit_scale("€m")[0] == "€"
    up = change(1665, "€ m", 1863, "€ m")
    assert up["text"] == "+11.9 %" and up["dir"] == "up" and up["pct"] == 11.89
    costs = change(-5863, "€ m", -5917, "€ m")  # costs written as negative numbers: they grew
    assert costs["text"] == "+0.9 %" and costs["dir"] == "up" and costs["magnitude"]
    assert change(59.7, "%", 59.3, "%")["text"] == "-0.4 pt"
    assert change(14, "bp", 22, "bp")["text"] == "+8 bp"
    scaled = change(1.2, "€ bn", 1300, "€ m")
    assert scaled["text"] == "+8.3 %" and scaled["converted"]
    assert change(-100, "€ m", 50, "€ m")["kind"] == "diff"  # across zero: no percentage
    assert change(5, "€ m", 5, "%")["kind"] == "units"
    assert change(17.4, "%", 17.4, "%")["text"] == "stable"


def test_pairs_point_at_numbers_of_value_columns() -> None:
    row = resolve(PAIRS[0], CUR, PREV)
    assert row is not None and row["cur"]["value"] == 1634 and row["prev"]["value"] == 2316
    assert row["change"]["text"] == "-29.4 %" and row["cur"]["page"] == "7" and row["prev"]["page"] == "5"
    assert resolve(PAIRS[1], CUR, PREV) is not None  # [row, col] and "r1 c1" forms
    assert resolve(PAIRS[5], CUR, PREV) is None and resolve(PAIRS[6], CUR, PREV) is None


def _docs(tmp_path: Path) -> tuple[list[LibDoc], TextStore]:
    out = _tree(tmp_path)
    return scan([Source(out)], {}), TextStore(tmp_path / "cache" / "text")


def test_comparison_streams_is_kept_and_replays(tmp_path: Path) -> None:
    docs, texts = _docs(tmp_path)
    cur, prev = docs[0], docs[1]
    folder = tmp_path / "cache"
    (folder / "extracts").mkdir(parents=True)
    (folder / "extracts" / f"{cur.key}.json").write_text(json.dumps(CUR), encoding="utf-8")
    (folder / "extracts" / f"{prev.key}.json").write_text(json.dumps(PREV), encoding="utf-8")
    calls: list[str] = []
    up = [True]

    def handler(request: httpx.Request) -> httpx.Response:
        if not up[0]:
            return httpx.Response(500, json={"error": "down"})
        prompt = json.loads(request.content)["messages"][1]["content"]
        calls.append(prompt)
        if "Pair the KPIs" in prompt:
            text = "\n".join(json.dumps(p) for p in PAIRS)
            return httpx.Response(200, content=_sse(*[text[i:i + 50] for i in range(0, len(text), 50)]),
                                  headers={"content-type": "text/event-stream"})
        return httpx.Response(200, content=_sse(json.dumps(BRIEF)), headers={"content-type": "text/event-stream"})

    ai = DocAI(folder=folder, texts=texts, endpoint=lambda: _endpoint(handler), prices=Prices(), ai_name="AI",
               max_chars=10_000)
    cmp = Comparer(ai, Extractor(ai))
    events = list(cmp.run(cur, prev))
    kinds = [e["type"] for e in events]
    assert kinds == ["start", "matching", "row", "row", "row", "row", "periods", "brief", "done"], kinds
    rows = [e["row"] for e in events if e["type"] == "row"]
    assert [r["tone"] for r in rows] == ["bad", "bad", "good", ""]  # costs grew, CET1 up, loans neutral
    assert rows[3]["change"]["converted"] and rows[3]["change"]["text"] == "+4 %"
    assert "999999" not in json.dumps(rows)  # values come from the tables, never from the AI
    assert "r0 | Profitability | Net income | c1=1634" in calls[0] and "+11.9" not in calls[0]
    assert "-29.4 %" in calls[1] and "[p. 7]" in calls[1]  # the brief is written from computed changes
    replay = list(cmp.run(cur, prev, offline=True))
    assert [e["type"] for e in replay] == kinds and replay[-1]["cached"] and len(calls) == 2
    assert cmp.kept()[0]["cur"]["id"] == cur.id
    up[0] = False
    again = list(cmp.run(cur, prev, refresh=True))
    assert again[-1]["cached"] and again[-1]["replay"] == "fallback"
    none = list(Comparer(ai, Extractor(ai)).run(prev, cur, offline=True))
    assert none[-1]["type"] == "error"


def test_previous_and_latest_documents() -> None:
    def doc(i: str, period: str, lang: str = "en", typ: str = "press_release", ext: str = ".pdf") -> LibDoc:
        return LibDoc(id=i, issuer="acme", issuer_name="Acme", path=Path(f"x/{i}{ext}"), rel=i, private=False,
                      type=typ, period=period, language=lang, sha256=i * 8)
    q4, q3fr, q3, q2 = doc("q4", "2025-Q4"), doc("q3fr", "2025-Q3", "fr"), doc("q3", "2025-Q3"), doc("q2", "2025-Q2")
    other = doc("ar", "2025-FY", typ="annual_report")
    docs = [q4, q3fr, q3, q2, other]
    assert period_key("2025-FY") == period_key("2025-Q4") > period_key("2025-H1") > period_key("2024")
    assert previous(q4, docs) is q3 and previous(q2, docs) is None and previous(other, docs) is None
    assert {d.id for d in latest(docs)} == {"q4", "q3fr", "ar"}
