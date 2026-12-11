# BRIX demo (Brix Collect, Brix Chat, Brix Extract)

A local web page that shows Brix Collect at work: a live diagram of each run (the AI lights
up only when it is called), a table filled from an Excel file, an enriched Excel export,
a document library where the AI summarises any filed document and answers questions
about it, and a third page that replays a real self-repair.

A showcase built on top of Retrievr; not part of the library itself.

## Run it

Use the Python environment where Retrievr is installed (with a host application,
the host's environment). No other dependency except `pypdf` (already installed with Retrievr in the
same environment) to read PDFs in the library: the server, the page and the Excel
reader/writer use the standard library only.

```
python demo.py                # opens Edge in app mode on http://127.0.0.1:8765
python demo.py --no-browser   # server only
```

Settings are in `demo.toml` (copy `demo.example.toml`). Press F11 in Edge for full screen.

## Using it

- Load the parameters file (Excel or CSV): drop it on the table, or press **Upload file**
  (key U) to pick it. Columns: name, url, access
  (private/public), years, documents (the request in plain words), force learning
  (yes/no), and optionally site id (the Retrievr site key, a slug of the name otherwise).
  `examples/kickoff_parameters.xlsx` is the kick-off file. A new file that would clear the
  results on screen asks first; no file can be loaded while a run is in progress.
- **Analyst time saved** (last meter): documents filed × the minutes the same work takes
  by hand (`[time_saved]` in `demo.toml`, 4 min a document by default). The assumption is
  shown in the meter's label and tooltip, and the end-of-run sentence repeats it.
- **Run all**, or **Run** / **Re-learn** on a row. Re-learn makes the AI learn the site
  again from scratch (real AI calls, never the response cache).
- **Found** is the number of documents matching the request; **Filed** the number of
  files on disk after the run. With `redownload = true` (default), a live run of a public
  site first deletes the files it filed earlier in the demo's output folder, so they are
  downloaded and shown again every time. Private rows never are.
- **Export enriched Excel** downloads the file with the result columns and a summary sheet.
- **Live / Recorded run**: every live run is recorded in `films/`. In "Recorded run" mode,
  Run plays the last recording of the row: no network, no AI, speed adjustable. This is
  the fallback if the network or a site fails during the demo.
- **Automation** (toolbar chip, key S): a concept panel for the kick-off. Manual,
  Scheduled (hourly to monthly, days, time) or Auto Watch (look for new documents every
  15 min to 24 h, closer watch in results weeks, alerts), a rhythm per site, the next 7
  days and the checks a month. Marked "Preview": the choice is kept in the browser and
  shown in the toolbar, nothing runs by itself. In Auto Watch, **What the team receives**
  shows the alert built from the newest kept comparison (page 3, "What changed"), with
  **Open in Brix** leading to it.
- **Moon / sun button** (key T): light (default) or dark theme, kept in the browser
  (`localStorage` key `bx-theme`).

Presenter keys: Space pause, + and − speed, F live/recorded, 1 2 3 4 pages, S automation,
T theme, U upload, ? help, Enter on page 4 starts the change. In the library and the
extraction: / search, ↑ ↓ previous or next document, Enter to ask, Esc closes the document;
C on the extraction: what changed since the previous period (again, or Esc: the table).

## Design

The page follows the BRIX art direction "Graphite" (reference: `docs/design/` of the BRIX
workspace). `static/brix/tokens.css` is a copy of its `tokens.css`: every colour, font and
radius in the CSS comes from a `--bx-*` token. Light first, one blue for action, neutral
badges with a coloured dot, and no colour for the AI: its work is marked with a processor
icon and a dashed outline. Copy the file again after any change of the reference; never
hard-code a colour in the page.

## Page 2: document library (Brix Chat)

Every file Brix Collect filed (the demo's `downloads/`, plus the host's folder for a private row),
by issuer then year, updated live after each run (new files glow). Selecting a document
shows:

- **The AI summary**: headline, key figures with their change and page, key points,
  three suggested questions. Made once per document (by content) and kept in
  `data/library/summaries/`: instant the next time, with the first reading's cost shown.
- **A chat about that document only** (no retrieval: its text is in the prompt, cut at
  `max_chars`). Answers stream, cite pages as chips that open the PDF at that page, and
  come in the language of the question. Each answer is kept in `data/library/answers/`.
- **Its metadata**: type, period, language, size, pages, source, collection date, recipe,
  fingerprint and how Brix Collect sorted it.

PDF and Excel (.xlsx) files are read (texts extracted once in a worker process with
`pypdf`, cached in `data/library/text/`); .xlsb and .zip are listed only. Private-portal
documents are listed masked: no AI, no preview.

**Recorded mode** replays kept summaries and answers with no network (an answer is found by
its question, whatever the conversation). If the AI is unreachable in Live mode, a kept
answer to the same question is replayed instead. Prepare the library before a demo:

```
python tools/warm_library.py              # texts and summaries of every document
python tools/warm_library.py --answers    # plus the answers to the suggested questions
python tools/warm_library.py --extracts   # plus the KPI tables of page 3
python tools/warm_library.py --compares   # plus "What changed": newest report vs the previous one
```

Settings in `demo.toml`, `[library]`: `model` (default: Retrievr's `model_small`),
`max_chars`, `warm` (extract texts in the background at start), `reasoning_effort` (sent
with chat questions for ~1 s answers; dropped by itself if the endpoint refuses it).

## Page 3: structured extraction for process (Brix Extract)

The same folders and list as the library; selecting a document asks the AI for one
table of its main KPIs, a "data product". There is no fixed schema: the AI picks the
layout that fits the document (periods, segments, ratios), in JSON Lines so each row
appears as it arrives (`brixdemo/extract.py`). Every row has a section, a unit and its
source page (a chip that opens the PDF there). The side panel shows the dataset name, its
schema, lineage (file, fingerprint, model, date) and exports: CSV and JSON (built in the
page) and Excel with a lineage sheet (`/api/library/extract.xlsx`). Tables are kept by
file fingerprint in `data/library/extracts/` (with the raw AI answer), replayed in
Recorded mode, and replayed in Live mode if the AI fails. The foot shows the keying time
saved (`minutes_per_table`).

### What changed

The side panel offers the earlier documents of the same issuer and type: the previous
period and the same period a year earlier (key C: the first one). The comparison
(`brixdemo/compare.py`) works on the two KPI tables (a missing one is extracted first):

1. The AI only **pairs** the rows that measure the same thing, by reference to cells of
   the two tables (`{"cur": {"row": 0, "col": 1}, "prev": {...}, "good": "up"}`). It writes
   no figure; a reference to anything but a number of a value column is dropped.
2. The code reads both values, converts the scale when needed (€ bn vs € m) and **computes
   every change**: a percentage, points for a ratio in %, bp, or the difference across
   zero. Costs written as negative numbers are compared on their amounts.
3. The AI writes a short brief (headline, 3–4 points with page chips, one thing to
   watch) from those computed changes only.

The table shows both values, the change coloured by whether more is better, a bar (worse
to the left, better to the right) and both source pages. Comparisons are kept in
`data/library/compares/`, replayed in Recorded mode and when the AI fails; CSV export.

## Page 4

`films/stories.json` holds real repairs recorded from Retrievr's mutation tests (a site's
saved pages, broken the way sites change, repaired by Retrievr with the AI answers of the
test cache). Rebuild it from a Retrievr checkout:

```
uv run --project <Retrievr> python tools/record_stories.py <Retrievr>
```

The "new site" tile uses the most recent recorded learning (Crédit Agricole first).

## Private portals

The demo never signs in. A private row runs through an adapter given by the host
application (`adapter = "module:factory"` in `demo.toml`, shape in `adapter_example.py`):
it opens the vault once at start (hidden prompt), signs in when the row runs and hands
Retrievr a `HostSession`. It can also give the transport to the host's AI endpoint.

## Service mode (Brix Collect REST API)

With `collect_url = "http://127.0.0.1:8810"` in `demo.toml`, the demo is a client of a
running Brix Collect service instead of running Retrievr itself:

- **Run** / **Re-learn** declare the row's site as a source (or update its name, request
  and years), start a run (`POST /v1/runs`) and follow its live events (Server-Sent
  Events). Pages read, each AI call and each document come from those events, so the
  diagram moves exactly as in the in-process mode. `redownload` and `fresh_ai_on_learn`
  are sent with the run. A private row needs its portal configured in the service, which
  signs in itself; the demo sends no credential.
- **The library** lists `GET /v1/documents` and copies each public file it reads (the AI
  and the PDF viewer need it) into `data/collect/`, fetched from its content URL. Files of
  private portals are listed masked and never copied.
- The header shows **Brix Collect API** with the contract version, and a red dot when the
  service is out of reach. Summaries, chat and extraction still run in the demo, with the
  AI endpoint of `retrievr_config` or of the adapter.

`tools/fake_collect.py` is a stand-in service following the same contract (scripted runs,
tiny PDF files), for trying this mode without the real one; the tests use it too.

## Costs shown

Every AI cost on screen is computed from the real token counts with the fixed prices of
`demo.toml` (`[cost]`), so the figures are the same on every machine.

## Layout

```
demo.py              entry point
brixdemo/server.py   HTTP server, JSON API, Server-Sent Events, job runner
brixdemo/driver.py   one Retrievr run per row, turned into diagram steps
brixdemo/service.py  service mode: runs and library through the Brix Collect REST API
brixdemo/collect_client.py  small client of that API (sources, runs, live events, files)
brixdemo/observe.py  transports and log tap that watch a run from outside
brixdemo/films.py    recording and playback of runs
brixdemo/sheet.py    parameters file and enriched export
brixdemo/xlsx.py     minimal .xlsx reader/writer (standard library)
brixdemo/library.py  document library: index from the manifests, text extraction
brixdemo/ai.py       summaries and document chat on the OpenAI-compatible endpoint
brixdemo/extract.py  structured extraction: KPI tables, kept and exported
brixdemo/compare.py  what changed: KPIs paired by the AI, changes computed by code, brief
static/              the page (no build step, no CDN); static/brix/tokens.css: BRIX tokens
tools/               example file, recipe install, page-3 recording, library warm-up
```
