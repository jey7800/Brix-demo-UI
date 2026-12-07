"use strict";
/* Page 3: structured extraction for process. Same folders and list as the library
   (library.js, mode "extract"); for the selected document, the AI builds a table of its
   main KPIs, row by row, with the page of each figure, and the table becomes a "data
   product" (schema, lineage, CSV / JSON / Excel). Uses app.js helpers and Library.kit. */
(function () {
  const K = () => Library.kit;
  const X = { byDoc: new Map() }; /* doc id -> run: {state, table, rows, notes, start, done, error, ctrl, t0} */
  window.XT = X;

  const ICON = {
    cpu: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M9.5 2.5v3M14.5 2.5v3M9.5 18.5v3M14.5 18.5v3M2.5 9.5h3M2.5 14.5h3M18.5 9.5h3M18.5 14.5h3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    db: '<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="5.5" rx="7.5" ry="2.8" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M4.5 5.5v13c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-13M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
    down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
    flow: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="19" cy="5.5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="19" cy="18.5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M7.4 11l9.2-4.4M7.4 13l9.2 4.4" stroke="currentColor" stroke-width="1.8"/></svg>',
    compare: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20V10M10 20V4M15 20v-8M20 20V7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.3-7.5 9.5-4.3-1.2-7.5-4.9-7.5-9.5V6z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8.5 12l2.5 2.5 4.5-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };
  const TYPE = { label: "string", text: "string", value: "decimal", change: "string" };

  /* ---------- formatting ---------- */
  function num(v) {
    if (typeof v !== "number") return v == null ? "" : String(v);
    const dec = (String(v).split(".")[1] || "").length;
    return v.toLocaleString("en-GB", { minimumFractionDigits: Math.min(dec, 4), maximumFractionDigits: 4 });
  }
  const tone = (s) => /^[-−–]/.test(String(s).trim()) ? "down" : /^\+/.test(String(s).trim()) ? "up" : "";
  function cell(v, col, i, animate) {
    if (v == null || v === "") return `<td class="${col.kind === "value" ? "num" : ""} nil">–</td>`;
    if (col.kind === "label") return `<td class="kpi">${esc(v)}</td>`;
    if (col.kind === "change") return `<td class="num"><span class="chg ${tone(v)}">${esc(v)}</span></td>`;
    if (col.kind === "value") {
      return typeof v === "number"
        ? `<td class="num"${animate ? ` data-n="${v}"` : ""}>${animate ? num(0 * v) : num(v)}</td>`
        : `<td class="num">${esc(v)}</td>`;
    }
    return `<td>${esc(v)}</td>`;
  }
  function source(p, d) {
    const page = String(p || "").trim();
    if (!page) return "";
    if (d && d.kind === "sheet" && !/^\d+$/.test(page)) return `<button class="cite sheet" data-sheet="${esc(page)}" title="Sheet ${esc(page)}">${esc(page)}</button>`;
    return K().citeChip(page, d);
  }
  const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

  /* ---------- state ---------- */
  const cur = () => { const d = K().doc(); return d ? X.byDoc.get(d.id) : null; };
  const shown = (id) => K().isShown() && K().doc() && K().doc().id === id && $("x-main");

  function select(d) {
    if (!d.readable) { X.byDoc.set(d.id, { state: "locked" }); paint(); return; }
    const r = X.byDoc.get(d.id);
    if (r && (r.state === "running" || r.state === "ready")) { paint(r.state === "ready"); return; }
    run(d.id, false);
  }

  async function run(id, refresh) {
    const old = X.byDoc.get(id);
    if (old && old.ctrl) old.ctrl.abort();
    const r = { state: "running", table: null, rows: [], notes: [], start: null, done: null, error: null, t0: performance.now(), ctrl: new AbortController() };
    X.byDoc.set(id, r);
    if (shown(id)) paint();
    const ticker = setInterval(() => { if (shown(id) && r.state === "running") paintPipe(r); else if (r.state !== "running") clearInterval(ticker); }, 250);
    try {
      const resp = await fetch("/api/library/extract", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, refresh: !!refresh, offline: K().offline() }), signal: r.ctrl.signal });
      if (!resp.ok || !resp.body) { const e = await resp.json().catch(() => ({})); throw new Error(e.error || `HTTP ${resp.status}`); }
      const reader = resp.body.getReader(), dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let k;
        while ((k = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, k); buf = buf.slice(k + 1);
          if (line.trim()) onEvent(id, r, JSON.parse(line));
        }
      }
    } catch (err) {
      if (err.name === "AbortError") return;
      r.error = K().cap(String(err.message || err)).replace(/\.?$/, ".");
    }
    clearInterval(ticker);
    if (!r.rows.length) { r.state = "failed"; r.error = r.error || "No table came back."; }
    else { r.state = "ready"; K().markExtracted(id); }
    r.ctrl = null;
    if (shown(id)) await finish(r);
  }

  function onEvent(id, r, e) {
    const vis = shown(id);
    switch (e.type) {
      case "start": /* a new attempt (or a replay after a failure): start again */
        r.start = e; r.table = null; r.rows = []; r.notes = [];
        if (vis) paint();
        break;
      case "table":
        r.table = e.table;
        if (vis) paint();
        break;
      case "row":
        r.rows.push(e.row);
        if (vis && !(r.start && r.start.cached)) addRow(r, e.row, r.rows.length - 1);
        break;
      case "notes": r.notes = e.notes || []; break;
      case "done": r.done = e; break;
      case "error": r.error = e.text; break;
    }
  }

  /* ---------- painting ---------- */
  function empty() {
    const n = (window.LIB && LIB.docs.filter((d) => d.readable).length) || 0;
    return `<div class="w-empty x-empty"><div>
      <div class="x-hero"><span class="fi pdf big"><b>PDF</b></span><i class="x-arrow"></i><span class="x-mini">${miniTable()}</span></div>
      <h2>From a PDF to a data product, in seconds.</h2>
      <p>Pick a document: ${esc(K().ai())} reads it and lays out its key figures as a clean table, each figure traced to its page, ready for the processes that need it.${n ? ` ${fmtInt.format(n)} documents can be read.` : ""}</p>
      <div class="feats">
        <div class="feat">${K().I.grid}<b>The right table</b><span>${esc(K().ai())} picks the layout that fits each document: periods, segments, ratios.</span></div>
        <div class="feat">${K().I.pages}<b>Traced to the page</b><span>Every row cites its source page. One click opens the document there.</span></div>
        <div class="feat">${ICON.db}<b>Ready for processes</b><span>Schema, lineage and exports: CSV, JSON, Excel. Kept, instant the next time.</span></div>
      </div></div></div>`;
  }
  function miniTable() {
    let h = "";
    for (let i = 0; i < 5; i++) h += `<i style="--i:${i}"><b></b><b></b><b></b></i>`;
    return h;
  }

  function paint(reveal) {
    const box = $("x-main");
    const d = K().doc();
    if (!box || !d) return;
    const r = X.byDoc.get(d.id);
    if (!r) { box.innerHTML = ""; return; }
    if (r.state === "locked") {
      const why = d.private
        ? ["Private portal document", "It stays inside Brix Collect: no AI reads documents from private portals. The metadata is all that leaves the vault."]
        : [`${d.format} files are not read by ${K().ai()}`, `${K().ai()} reads PDF and Excel (.xlsx) files.`];
      box.innerHTML = `<div class="x-card"><div class="sum locked"><h3>${esc(why[0])}</h3><p>${esc(why[1])}</p></div></div>`;
      return;
    }
    box.innerHTML = `
      <section class="x-card">
        <div class="pipe" id="x-pipe"></div>
        <div class="x-tablehead" id="x-thead"></div>
        <div class="x-scroll" id="x-scroll"></div>
        <div class="x-foot" id="x-foot"></div>
      </section>
      <aside class="x-side" id="x-side"></aside>`;
    if (window.Compare && Compare.active(d.id) && r.state === "ready") {  /* "What changed" in place of the table */
      paintSide(r);
      Compare.mount(box.querySelector(".x-card"), d);
      return;
    }
    box.querySelector(".x-card").addEventListener("click", onClick);
    paintPipe(r); paintTitle(r); paintTable(r, reveal); paintFoot(r); paintSide(r);
  }

  function paintPipe(r) {
    const el = $("x-pipe");
    if (!el) return;
    const d = K().doc(), s = r.start || {}, t = (K().info() && K().info().text) || {};
    const total = s.pages_total || t.pages || d.pages || 0;
    const unit = (s.unit || t.unit || (d.kind === "sheet" ? "sheets" : "pages"));
    const wait = (performance.now() - r.t0) / 1000;
    const step = r.state === "ready" ? 4 : r.rows.length ? 3 : r.state === "running" ? 2 : 0;
    const st = (n) => (step > n ? "done" : step === n ? (r.state === "running" ? "on" : "done") : "");
    const aiText = r.state === "failed" ? "No answer" : step > 2 ? "Done" : (r.start && r.start.cached ? "Recalled" : `Reading · ${wait.toFixed(1)} s`);
    const cols = r.table ? r.table.columns.length : 0;
    el.className = "pipe" + (r.state === "failed" ? " failed" : "");
    el.innerHTML = `
      <div class="ps ${step >= 1 ? "done" : "on"}"><span class="pi">${K().fileIcon(d)}</span><span><b>Document</b><small>${total ? `${fmtInt.format(total)} ${unit}` : esc(d.format)}</small></span></div>
      <i class="pl ${step >= 2 ? "lit" : ""}"></i>
      <div class="ps ai ${st(2)}"><span class="pi"><span class="orbi${step === 2 && r.state === "running" ? " live" : ""}"></span></span><span><b>${esc(K().ai())}</b><small>${esc(aiText)}</small></span></div>
      <i class="pl ${step >= 3 ? "lit" : ""}"></i>
      <div class="ps ${st(3)}"><span class="pi">${K().I.grid}</span><span><b>Structured table</b><small>${r.rows.length ? `${r.rows.length} rows × ${cols} columns` : "Waiting for rows"}</small></span></div>
      <i class="pl ${step >= 4 ? "lit" : ""}"></i>
      <div class="ps prod ${step >= 4 ? "done" : ""}"><span class="pi">${ICON.db}</span><span><b>Data product</b><small>${step >= 4 ? "Ready for processes" : "Schema · lineage · export"}</small></span></div>`;
  }

  function paintTitle(r) {
    const el = $("x-thead");
    if (!el) return;
    const t = r.table;
    if (r.state === "failed" && !t) {
      el.innerHTML = `<div class="x-fail"><h3>No table this time</h3><p>${esc(r.error || "")}</p><button class="wbtn retry" data-act="retry">${K().I.redo}Try again</button></div>`;
      return;
    }
    if (!t) {
      el.innerHTML = `<div class="x-title"><h3 class="ghost">${esc(K().ai())} is reading the document and choosing the table's layout…</h3><p class="x-desc">No fixed template: the columns depend on what this document reports.</p></div>`;
      return;
    }
    const chips = [t.entity, t.period, t.currency].filter(Boolean).map((c) => `<span class="chip">${esc(c)}</span>`).join("");
    const redo = r.state === "ready" && !K().offline() ? `<button class="redo" data-act="redo" title="Extract again (calls ${esc(K().ai())})">${K().I.redo}</button>` : "";
    const flag = r.state === "running" ? '<span class="flag fresh">Extracting live</span>'
      : r.done && r.done.cached ? `<span class="flag">Instant · kept table</span>` : r.done ? '<span class="flag fresh">Just extracted</span>' : "";
    el.innerHTML = `<div class="x-title"><div class="x-tt"><h3>${esc(t.title)}</h3>${flag}${redo}</div>
      ${t.description ? `<p class="x-desc">${esc(t.description)}</p>` : ""}<div class="chips">${chips}</div></div>`;
  }

  function header(t) {
    return `<thead><tr>${t.columns.map((c) => `<th class="${c.kind === "value" || c.kind === "change" ? "num" : ""}">${esc(c.label)}</th>`).join("")}<th>Unit</th><th>Source</th></tr></thead>`;
  }
  function rowHtml(t, row, i, animate) {
    const d = K().doc();
    return `<tr class="xr" data-i="${i}">${t.columns.map((c, k) => cell(row.cells[k], c, k, animate)).join("")}<td class="unit">${esc(row.unit || "")}</td><td class="src">${source(row.page, d)}</td></tr>`;
  }
  const secRow = (t, name) => `<tr class="xsec"><td colspan="${t.columns.length + 2}"><span>${esc(name)}</span></td></tr>`;

  function paintTable(r, reveal) {
    const el = $("x-scroll");
    if (!el) return;
    if (!r.table) {
      el.innerHTML = r.state === "failed" ? "" : `<div class="x-skel">${Array.from({ length: 9 }, (_, i) => `<i style="--i:${i}"><b></b><b></b><b></b><b></b></i>`).join("")}</div>`;
      return;
    }
    const t = r.table;
    let body = "", sec = null;
    r.rows.forEach((row, i) => {
      if (row.section && row.section !== sec) { sec = row.section; body += secRow(t, sec); }
      body += rowHtml(t, row, i, !!reveal);
    });
    el.innerHTML = `<table class="xt" id="xt">${header(t)}<tbody>${body}</tbody></table>`;
    if (reveal) {
      el.querySelectorAll("tbody tr").forEach((tr, i) => {
        const k = Math.min(i, 30);
        tr.classList.add("rise"); tr.style.setProperty("--i", k);
        tr.querySelectorAll("td[data-n]").forEach((td) => setTimeout(() => countUp(td), 60 + k * 45));
      });
    }
  }

  function addRow(r, row, i) {
    const tb = document.querySelector("#xt tbody");
    if (!tb) { paintTable(r); return; }
    const t = r.table;
    const prev = r.rows[i - 1];
    if (row.section && (!prev || prev.section !== row.section)) tb.insertAdjacentHTML("beforeend", secRow(t, row.section));
    tb.insertAdjacentHTML("beforeend", rowHtml(t, row, i, true));
    const tr = tb.lastElementChild;
    tr.classList.add("in");
    tr.querySelectorAll("td[data-n]").forEach(countUp);
    const sc = $("x-scroll");
    if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140) sc.scrollTop = sc.scrollHeight;
    paintPipe(r); paintFoot(r);
  }
  function countUp(td) {
    const v = Number(td.dataset.n), t0 = performance.now(), ms = 650;
    td.removeAttribute("data-n");
    (function frame() {
      const k = Math.min(1, (performance.now() - t0) / ms), e = 1 - Math.pow(1 - k, 3);
      td.textContent = k < 1 ? num(Number((v * e).toFixed((String(v).split(".")[1] || "").length))) : num(v);
      if (k < 1) requestAnimationFrame(frame);
    })();
  }

  function paintFoot(r) {
    const el = $("x-foot");
    if (!el) return;
    if (!r.table) { el.innerHTML = ""; return; }
    const rows = r.rows.length;
    const values = r.rows.reduce((a, row) => a + row.cells.slice(1).filter((v) => v != null && v !== "").length, 0);
    const traced = r.rows.filter((row) => row.page).length;
    const d = r.done;
    let cost = "";
    if (d && d.cached && d.first) {
      cost = `<span class="free">0 tokens now: kept from the first extraction</span><span>first run ${fmtInt.format((d.first.input_tokens || 0) + (d.first.output_tokens || 0))} tokens · ${fmtEur(d.first.cost)} · ${K().secs(d.first.seconds)}</span>`;
    } else if (d) {
      cost = `<span><b>${fmtInt.format((d.input_tokens || 0) + (d.output_tokens || 0))}</b> tokens</span><span><b>${fmtEur(d.cost)}</b></span><span><b>${K().secs(d.seconds)}</b></span>`;
    }
    const s = r.start || {};
    const read = s.pages_total && s.pages_read < s.pages_total ? `<span>Read ${s.pages_read} of ${s.pages_total} ${s.unit}</span>` : "";
    const mins = (window.KS && KS.minutes && KS.minutes.table) || 20;
    const saved = r.state === "ready" ? `<span class="saved" title="Estimate: ${mins} minutes by hand to find the figures in the report, key each value with its unit, note its page and check the totals">≈ ${fmtMinutes(mins)} of keying saved</span>` : "";
    el.innerHTML = `<span class="ok"><b>${rows}</b> rows</span><span><b>${fmtInt.format(values)}</b> values</span>
      <span class="${traced === rows ? "ok" : ""}"><b>${pct(traced, rows)} %</b> traced to a ${K().doc().kind === "sheet" ? "sheet" : "page"}</span>${read}${saved}<span class="sp"></span>${cost}`;
  }

  function paintSide(r) {
    const el = $("x-side");
    if (!el) return;
    const d = K().doc(), t = r.table;
    if (!t) {
      el.innerHTML = `<section><span class="cap">Data product</span><div class="x-wait">${ICON.db}<span>The schema, lineage and exports appear with the table.</span></div></section>${uses()}`;
      return;
    }
    const ready = r.state === "ready";
    const pick = ready && window.Compare ? Compare.picker(d) : "";
    const schema =[...t.columns.map((c, i) => [i === 0 ? "kpi" : slug(c.label), TYPE[c.kind] || "string"]), ["unit", "string"], [d.kind === "sheet" ? "source_sheet" : "source_page", d.kind === "sheet" ? "string" : "integer"]];
    if (t.columns.length) schema.unshift(["section", "string"]);
    const first = r.done && r.done.first;
    el.innerHTML = `${pick}
      <section><span class="cap">Data product</span>
        <div class="x-name"><code title="${esc(t.name)}">${esc(t.name)}</code><button class="x-copy" data-act="copy" title="Copy the name">${ICON.copy}</button></div>
      </section>
      <section><span class="cap">Schema</span><div class="x-schema">${schema.map(([n, ty]) => `<div><code>${esc(n)}</code><em class="${ty}">${ty}</em></div>`).join("")}</div></section>
      <section><span class="cap">Lineage</span><dl class="x-lin">
        <dt>Source</dt><dd>${esc(d.issuer_name)} · ${esc(d.format)}</dd>
        <dt>Fingerprint</dt><dd class="mono">${esc((d.sha256 || "").slice(0, 12))}…</dd>
        <dt>Extracted by</dt><dd>${esc(K().ai())} · ${esc(((r.start && r.start.model) || K().model()).split("/").pop())}</dd>
        <dt>When</dt><dd>${esc(K().when((first && first.at) || new Date().toISOString()))}</dd>
      </dl></section>
      <section><span class="cap">Export</span><div class="x-exp">
        <button class="wbtn" data-act="csv" ${ready ? "" : "disabled"}>${ICON.down}CSV</button>
        <button class="wbtn" data-act="json" ${ready ? "" : "disabled"}>${ICON.down}JSON</button>
        <button class="wbtn xl" data-act="xlsx" ${ready ? "" : "disabled"}>${ICON.down}Excel</button>
      </div></section>
      ${r.notes && r.notes.length ? `<section><span class="cap">Scope notes</span><ul class="x-notes">${r.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></section>` : ""}
      ${uses()}`;
    el.onclick = onClick;
  }
  function uses() {
    return `<section class="x-uses"><span class="cap">Tomorrow, in production</span>
      <div>${ICON.flow}<span><b>Same call on every new filing</b>One table per document, the day it is published.</span></div>
      <div>${ICON.compare}<span><b>Issuers side by side</b>Tables stack into one dataset for monitoring and analysis.</span></div>
      <div>${ICON.shield}<span><b>Controlled</b>Each figure keeps its page and file fingerprint for audit.</span></div></section>`;
  }
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "value";

  async function finish(r) {
    if (r.start && r.start.cached && r.rows.length) { paint(true); return; }
    paintPipe(r); paintTitle(r); paintFoot(r); paintSide(r);
    if (r.state === "failed" && !r.table) paintTable(r);
  }

  /* ---------- actions ---------- */
  function onClick(ev) {
    const d = K().doc();
    if (!d) return;
    const c = ev.target.closest(".cite[data-page]");
    if (c) { Library.openViewer(d.id, Number(c.dataset.page) || 1); return; }
    const sh = ev.target.closest(".cite[data-sheet]");
    if (sh) { Library.openViewer(d.id, 1, sh.dataset.sheet); return; }
    const b = ev.target.closest("[data-act]");
    if (!b) return;
    const r = X.byDoc.get(d.id);
    const act = b.dataset.act;
    if (act === "cmp" && window.Compare) {
      if (Compare.shownWith(d.id) === b.dataset.prev) Compare.back(d.id);
      else Compare.open(d.id, b.dataset.prev);
    }
    else if (act === "retry" || act === "redo") run(d.id, act === "redo");
    else if (act === "copy" && r && r.table) { navigator.clipboard.writeText(r.table.name).then(() => toast("Dataset name copied.")).catch(() => {}); }
    else if (act === "csv" && r) save(`${r.table.name}.csv`, "text/csv;charset=utf-8", "﻿" + csv(r, d));
    else if (act === "json" && r) save(`${r.table.name}.json`, "application/json", JSON.stringify(json(r, d), null, 2));
    else if (act === "xlsx") { location.href = `/api/library/extract.xlsx?id=${encodeURIComponent(d.id)}`; }
  }
  function save(name, type, text) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`${name} saved.`);
  }
  function csv(r, d) {
    const q = (v) => { const s = v == null ? "" : String(v); return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const head = ["section", ...r.table.columns.map((c) => c.label), "unit", d.kind === "sheet" ? "source_sheet" : "source_page"];
    return [head, ...r.rows.map((row) => [row.section, ...row.cells, row.unit, row.page])].map((l) => l.map(q).join(",")).join("\r\n");
  }
  function json(r, d) {
    const t = r.table, keys = t.columns.map((c, i) => (i === 0 ? "kpi" : slug(c.label)));
    return {
      dataset: t.name, title: t.title, description: t.description, entity: t.entity, period: t.period, currency: t.currency,
      schema: [{ name: "section", type: "string" }, ...t.columns.map((c, i) => ({ name: keys[i], label: c.label, type: TYPE[c.kind] || "string" })),
        { name: "unit", type: "string" }, { name: "source_page", type: d.kind === "sheet" ? "string" : "integer" }],
      rows: r.rows.map((row) => Object.fromEntries([["section", row.section], ...keys.map((k, i) => [k, row.cells[i] ?? null]), ["unit", row.unit], ["source_page", /^\d+$/.test(row.page) ? Number(row.page) : row.page]])),
      lineage: { issuer: d.issuer_name, document: d.title, file: d.rel, sha256: d.sha256, url: d.url, extracted_by: K().ai(),
        model: (r.start && r.start.model) || K().model(), notes: r.notes },
    };
  }

  window.Extract = {
    empty,
    paint() { const r = cur(); paint(!!(r && r.state === "ready")); },
    select(d) { select(d); },
    ready: (id) => { const r = X.byDoc.get(id); return !!(r && r.state === "ready"); },
    /* for compare.js and schedule.js */
    num,
    save,
  };
})();
