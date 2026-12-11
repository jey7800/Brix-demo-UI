"""Prepare the document library before the demo: extract every text, write every AI
summary (kept, so they open instantly), and optionally record the answers to each
summary's suggested questions (replayed in Recorded mode, with no network).

    python tools/warm_library.py                       # texts + summaries, all issuers
    python tools/warm_library.py --issuer airbus --answers
    python tools/warm_library.py --extracts            # + the KPI tables of Structured extraction
    python tools/warm_library.py --compares            # + "What changed": newest report vs the previous one
    python tools/warm_library.py --texts-only

Run it with the demo's Python environment and settings (demo.toml): the AI calls go
through the same endpoint as in the page. Summaries already made are skipped.
"""

from __future__ import annotations

import argparse
import logging
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(1, str(Path.cwd()))  # the host app's package (adapter), when started from its folder

from brixdemo.adapter import load_adapter  # noqa: E402
from brixdemo.ai import AIError  # noqa: E402
from brixdemo.compare import latest, previous  # noqa: E402
from brixdemo.config import DemoConfig, load_env_file  # noqa: E402
from brixdemo.library import TextUnavailableError  # noqa: E402
from brixdemo.server import App  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Prepare the document library (texts, summaries, answers)")
    parser.add_argument("--config", type=Path, default=HERE / "demo.toml")
    parser.add_argument("--issuer", action="append", default=[], help="only this issuer folder (repeatable)")
    parser.add_argument("--texts-only", action="store_true", help="extract texts, no AI call")
    parser.add_argument("--answers", action="store_true", help="also record the answers to suggested questions")
    parser.add_argument("--extracts", action="store_true", help="also extract each document's KPI table")
    parser.add_argument("--compares", action="store_true",
                        help="also compare the newest report of each kind with the previous one (What changed)")
    parser.add_argument("--refresh", action="store_true", help="write the summaries again")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s: %(message)s")

    cfg = DemoConfig.load(args.config if args.config.is_file() else None)
    cfg.library.warm = False
    load_env_file(cfg.env_file)
    adapter = load_adapter(cfg.adapter, service=bool(cfg.collect_url)) if not args.texts_only else None
    app = App(cfg, adapter)
    docs = [d for d in app.library_docs() if d.readable and (not args.issuer or d.issuer in args.issuer)]
    print(f"{len(docs)} documents the AI can read")
    totals = {"tokens": 0, "cost": 0.0, "summaries": 0, "answers": 0, "tables": 0, "compares": 0, "failed": 0}
    started = time.monotonic()
    try:
        for i, doc in enumerate(docs, 1):
            label = f"[{i}/{len(docs)}] {doc.rel}"
            try:
                text = app.texts.get(doc)
            except TextUnavailableError as exc:
                print(f"{label}: no text ({exc})")
                continue
            if args.texts_only:
                print(f"{label}: {len(text.pages)} {'pages' if text.kind == 'pdf' else 'sheets'}")
                continue
            try:
                had = app.ai.has_summary(doc) and not args.refresh
                summary = app.ai.summary(doc, refresh=args.refresh)
                if not had:
                    totals["summaries"] += 1
                    totals["tokens"] += summary["input_tokens"] + summary["output_tokens"]
                    totals["cost"] += summary["cost"]
                print(f"{label}: summary {'kept' if had else f'written in {summary['seconds']} s'}")
                if args.answers:
                    for q in summary.get("questions", []):
                        history = [{"role": "user", "content": q}]
                        if app.ai.has_answer(doc, q):
                            continue
                        for event in app.ai.chat(doc, history):
                            if event["type"] == "done":
                                totals["answers"] += 1
                                totals["tokens"] += event["input_tokens"] + event["output_tokens"]
                                totals["cost"] += event["cost"]
                            elif event["type"] == "error":
                                print(f"    answer failed: {event['text']}")
                if args.extracts and not app.extracts.has(doc):
                    rows = 0
                    for event in app.extracts.run(doc):
                        rows += event["type"] == "row"
                        if event["type"] == "done":
                            totals["tables"] += 1
                            totals["tokens"] += event["input_tokens"] + event["output_tokens"]
                            totals["cost"] += event["cost"]
                            print(f"    table: {rows} rows in {event['seconds']} s")
                        elif event["type"] == "error":
                            totals["failed"] += 1
                            print(f"    table failed: {event['text']}")
            except AIError as exc:
                totals["failed"] += 1
                print(f"{label}: FAILED {exc}")
        if args.compares and not args.texts_only:
            compare_all(app, docs, totals)
    finally:
        app.close()
    print(f"\n{totals['summaries']} summaries, {totals['answers']} answers, {totals['tables']} tables and "
          f"{totals['compares']} comparisons written, "
          f"{totals['failed']} failed, "
          f"{totals['tokens']:,} tokens, EUR {totals['cost']:.4f} at the demo's prices, "
          f"{time.monotonic() - started:.0f} s")
    return 1 if totals["failed"] else 0


def compare_all(app: App, docs: list, totals: dict) -> None:
    """The newest report of each issuer, type and language against the one the page offers
    first (the previous period): kept, so "What changed" and the Auto Watch alert replay it."""
    pairs = [(d, previous(d, docs)) for d in latest(docs)]
    pairs = [(d, p) for d, p in pairs if p is not None]
    print(f"\n{len(pairs)} comparisons to prepare (newest report vs the previous one)")
    for i, (cur, prev) in enumerate(pairs, 1):
        label = f"[{i}/{len(pairs)}] {cur.issuer} {cur.type} {cur.period} vs {prev.period}"
        if app.compares.cached(cur, prev) is not None:
            print(f"{label}: kept")
            continue
        rows = 0
        for event in app.compares.run(cur, prev):
            rows += event["type"] == "row"
            if event["type"] == "done":
                totals["compares"] += 1
                totals["tokens"] += event["input_tokens"] + event["output_tokens"] + event.get("extract_tokens", 0)
                totals["cost"] += event["cost"] + event.get("extract_cost", 0.0)
                print(f"{label}: {rows} KPIs compared in {event['seconds']} s")
            elif event["type"] == "error":
                totals["failed"] += 1
                print(f"{label}: FAILED {event['text']}")


if __name__ == "__main__":
    sys.exit(main())
