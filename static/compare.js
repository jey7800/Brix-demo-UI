"use strict";
/* Structured extraction, "What changed": the selected document against an earlier one of
   the same issuer (the previous period, or the same period a year earlier). The AI only
   pairs the KPIs of the two tables; the code reads both values and computes every change; then
   the AI writes a short brief from those computed changes. Shown in place of the table
   (extract.js), with the picker in the data product panel. Uses app.js helpers and Library.kit. */
(function () {
  const K = () => Library.kit;
  const C = { runs: new Map(), view: new Map() }; /* "cur|prev" -> run; doc id -> previous doc id shown */
  window.CMP = C;

  const ICON = {
    delta: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 18l5-6 4 3 7-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M15 6h5v5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    calc: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8 7.5h8M8.5 12h1M11.5 12h1M14.5 12h1M8.5 15.5h1M11.5 15.5h1M14.5 15.5h1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    watch: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
    down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  /* ---------- which earlier documents ---------- */
  const RANK = { Q1: 1, H1: 2, Q2: 2, "9M": 3, Q3: 3, Q4: 4, H2: 4, FY: 4 };
  function pkey(period) {
    const m = /^(\d{4})(?:-(\w+))?$/.exec(period || "");
    return m ? Number(m[1]) * 10 + (RANK[m[2]] ?? 4) : null;
  }
  function best(d, list) {
    /* same rule as compare.previous() in Python, so that warm_library.py --compares records it */
    return list.sort((a, b) => (b.language === d.language) - (a.language === d.language)
      || (b.kind === d.kind) - (a.kind === d.kind))[0];
  }
  /* Earlier documents of the same issuer and type: the previous period, then the same period
     a year earlier. */
  function candidates(d) {
    const k = pkey(d.period);
    if (k == null || !d.readable) return [];
    const docs = (window.LIB && LIB.docs) || [];
    const same = docs.filter((x) => x.id !== d.id && x.issuer === d.issuer && x.type === d.type && x.readable
      && x.sha256 !== d.sha256 && pkey(x.period) != null && pkey(x.period) < k);
    if (!same.length) return [];
    const top = Math.max(...same.map((x) => pkey(x.period)));
    const out = [];
    const prev = best(d, same.filter((x) => pkey(x.period) === top));
    if (prev) out.push({ doc: prev, why: "Previous period" });
    const part = (d.period || "").split("-")[1];
    const want = `${Number(d.period.slice(0, 4)) - 1}${part ? "-" + part : ""}`;
    const ya = best(d, same.filter((x) => x.period === want));
    if (ya && (!prev || ya.id !== prev.id)) out.push({ doc: ya, why: "A year earlier" });
    return out;
  }

  function picker(d) {
    const list = candidates(d);
    if (!list.length) return "";
    const on = C.view.get(d.id);
    return `<section class="cmp-pick"><span class="cap">What changed</span>${list.map(({ doc, why }, i) =>
      `<button class="cmpb${on === doc.id ? " on" : ""}" data-act="cmp" data-prev="${doc.id}" title="Compare with ${esc(doc.title)}">${ICON.delta}`
      + `<span><b>vs ${esc(doc.period_label || doc.period || doc.title)}</b><small>${esc(why)}${doc.extract ? "" : " · table to extract"}</small></span>`
      + `${i === 0 ? "<kbd>C</kbd>" : ""}</button>`).join("")}</section>`;
  }

  /* ---------- running a comparison ---------- */
  const keyOf = (cur, prev) => `${cur}|${prev}`;
  const shown = (r) => K().isShown() && K().doc() && K().doc().id === r.cur && C.view.get(r.cur) === r.prev && $("c-pipe");

  async function run(cur, prev, refresh) {
    const key = keyOf(cur, prev);
    const old = C.runs.get(key);
    if (old && old.ctrl) old.ctrl.abort();
    const r = { cur, prev, state: "running", rows: [], brief: null, periods: null, prep: {}, start: null, done: null,
      error: null, matching: false, t0: performance.now(), tm: 0, ctrl: new AbortController() };
    C.runs.set(key, r);
    if (shown(r)) Extract.paint();
    const ticker = setInterval(() => { if (r.state !== "running") clearInterval(ticker); else if (shown(r)) paintPipe(r); }, 250);
    try {
      const resp = await fetch("/api/library/compare", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: cur, prev, refresh: !!refresh, offline: K().offline() }), signal: r.ctrl.signal });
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
          if (line.trim()) onEvent(r, JSON.parse(line));
        }
      }
    } catch (err) {
      if (err.name === "AbortError") return;
      r.error = K().cap(String(err.message || err)).replace(/\.?$/, ".");
    }
    clearInterval(ticker);
    r.state = r.rows.length && r.brief ? "ready" : "failed";
    if (r.state === "failed") r.error = r.error || "No comparison came back.";
    r.ctrl = null;
    if (shown(r)) paintAll(r, !!(r.start && r.start.cached));
  }

  function onEvent(r, e) {
    switch (e.type) {
      case "start": /* a new attempt, or a kept comparison replayed after a failure */
        r.start = e; r.rows = []; r.brief = null; r.matching = false; r.paired = false;
        break;
      case "prep":
        r.prep[e.which] = e;
        if (e.state === "done") K().markExtracted(e.doc);
        break;
      case "matching": r.matching = true; r.periods = e.periods; r.tm = performance.now(); break;
      case "row":
        r.rows.push(e.row);
        if (shown(r) && !(r.start && r.start.cached)) addRow(r, e.row, r.rows.length - 1);
        return;
      case "periods": r.periods = e.periods; r.paired = true; break;
      case "brief": r.brief = e.brief; break;
      case "done": r.done = e; break;
      case "error": r.error = e.text; break;
    }
    if (shown(r)) { paintPipe(r); paintHead(r); paintBrief(r); }
  }

  /* ---------- painting ---------- */
  function mount(card, d) {
    const prev = C.view.get(d.id);
    card.classList.add("c-card");
    card.innerHTML = `<div class="pipe" id="c-pipe"></div><div class="c-head" id="c-head"></div>
      <div class="c-body" id="c-body"><div id="c-brief"></div><div id="c-table"></div></div><div class="x-foot" id="c-foot"></div>`;
    card.onclick = onClick;
    const r = C.runs.get(keyOf(d.id, prev));
    if (!r) { run(d.id, prev, false); return; }
    paintAll(r, r.state === "ready");
  }
  function paintAll(r, reveal) { paintPipe(r); paintHead(r); paintBrief(r, reveal); paintTable(r, reveal); paintFoot(r); }

  const prevDoc = (r) => LIB.byId.get(r.prev) || {};
  const per = (r, side) => (r.periods && r.periods[side]) || (side === "cur" ? K().doc().period_label : prevDoc(r).period_label) || "";

  function paintPipe(r) {
    const el = $("c-pipe");
    if (!el) return;
    const p = r.prep.previous || r.prep.current;
    const prepping = p && p.state === "extracting";
    const step = r.state === "ready" || r.brief ? 5 : r.paired ? 4 : r.rows.length ? 3 : r.matching ? 2 : 1;
    const st = (n) => (r.state === "failed" && step === n ? "" : step > n ? "done" : step === n ? (r.state === "running" ? "on" : "done") : "");
    const wait = (performance.now() - (r.tm || r.t0)) / 1000;
    const cached = r.start && r.start.cached;
    const tables = prepping ? `Extracting · ${p.rows || 0} rows` : cached ? "Kept tables" : "Both tables ready";
    const pairs = r.rows.length ? `${r.rows.length} KPIs paired` : step === 2 ? (cached ? "Recalled" : `Pairing · ${wait.toFixed(1)} s`) : "Pairs the KPIs";
    el.className = "pipe c-pipe" + (r.state === "failed" ? " failed" : "");
    el.innerHTML = `
      <div class="ps ${st(1)}"><span class="pi">${K().I.grid}</span><span><b>Two KPI tables</b><small>${esc(tables)}</small></span></div>
      <i class="pl ${step >= 2 ? "lit" : ""}"></i>
      <div class="ps ai ${st(2)}"><span class="pi"><span class="orbi${step === 2 && r.state === "running" ? " live" : ""}"></span></span><span><b>${esc(K().ai())}</b><small>${esc(pairs)}</small></span></div>
      <i class="pl ${step >= 3 ? "lit" : ""}"></i>
      <div class="ps code ${st(3)}"><span class="pi">${ICON.calc}</span><span><b>Code computes</b><small>${r.rows.length ? `${r.rows.length} changes · by code` : "Every change, by code"}</small></span></div>
      <i class="pl ${step >= 4 ? "lit" : ""}"></i>
      <div class="ps ai prod ${step >= 5 ? "done" : st(4)}"><span class="pi">${ICON.delta}</span><span><b>The brief</b><small>${r.brief ? "Ready to read" : step >= 3 && r.state === "running" ? `${esc(K().ai())} writes it…` : "What changed, in words"}</small></span></div>`;
  }

  function paintHead(r) {
    const el = $("c-head");
    if (!el) return;
    const d = K().doc(), p = prevDoc(r);
    const flag = r.state === "running" ? '<span class="flag fresh">Comparing live</span>'
      : r.done && r.done.cached ? '<span class="flag">Instant · kept comparison</span>' : r.done ? '<span class="flag fresh">Just compared</span>' : "";
    const redo = r.state === "ready" && !K().offline() ? `<button class="redo" data-act="cmp-redo" title="Compare again (calls ${esc(K().ai())})">${K().I.redo}</button>` : "";
    const csv = r.state === "ready" ? `<button class="wbtn c-csv" data-act="cmp-csv" title="Download the comparison">${ICON.down}CSV</button>` : "";
    el.innerHTML = `<div class="x-tt"><button class="c-back" data-act="cmp-back" title="Back to the table (C)">${ICON.back}Table</button>
        <h3>What changed <em>${esc(per(r, "cur"))}</em><span>vs</span><em class="old">${esc(per(r, "prev"))}</em></h3>${flag}${redo}${csv}</div>
      <p class="x-desc">${esc(d.title)} compared with ${esc(p.title || "the earlier document")}. ${esc(K().ai())} lines up the KPIs and writes the brief; <b>every figure and change is computed by code</b> from the two tables.</p>`;
  }

  function paintBrief(r, reveal) {
    const el = $("c-brief");
    if (!el) return;
    const top = `<div class="sum-top"><span class="orbi${r.state === "running" && !r.brief ? " live" : ""}"></span><b>${esc(K().ai())} brief</b><small>${esc(K().model())}</small></div>`;
    if (r.state === "failed" && !r.brief) {
      el.innerHTML = `<div class="sum failed c-brief">${top}<h3>No comparison this time</h3><p>${esc(r.error || "")}</p><button class="wbtn retry" data-act="cmp-retry">${K().I.redo}Try again</button></div>`;
      return;
    }
    if (!r.brief) {
      const what = r.rows.length ? `${esc(K().ai())} writes the brief from the ${r.rows.length} changes the code computed…` : r.matching ? `${esc(K().ai())} lines up the KPIs of the two tables…` : "The KPI tables of both documents come first…";
      el.innerHTML = `<div class="sum c-brief wait">${top}<p class="c-wait">${what}</p><div class="skel"><i style="width:88%"></i><i style="width:72%"></i><i style="width:80%"></i></div></div>`;
      return;
    }
    const b = r.brief, d = K().doc();
    const pts = (b.points || []).map((p) => `<li class="rvi">${K().inline(p, d)}</li>`).join("");
    el.innerHTML = `<div class="sum c-brief">${top}<h3 class="rvi">${K().inline(b.headline, d)}</h3>${pts ? `<ul class="pts">${pts}</ul>` : ""}
      ${b.watch ? `<div class="c-watch rvi">${ICON.watch}<span><b>To watch</b>${K().inline(b.watch, d)}</span></div>` : ""}</div>`;
    if (reveal !== false) el.querySelectorAll(".rvi").forEach((x, i) => { x.classList.add("rv"); x.style.setProperty("--d", i); });
  }

  function valueCell(side, cls) {
    return `<td class="num ${cls || ""}"${side.converted ? ' title="Converted to the same unit"' : ""}>${Extract.num(side.value)}<small>${esc(side.unit || "")}</small></td>`;
  }
  function bar(ch, tone) {
    let w = 0;
    if (ch.kind === "pct" && ch.pct != null) w = Math.abs(ch.pct);
    else if (ch.kind === "pt") w = Math.abs(ch.diff) * 10;
    else if (ch.kind === "bp") w = Math.abs(ch.diff) / 10;
    w = Math.min(50, (Math.min(w, 40) / 40) * 50);
    if (!w || ch.dir === "flat") return '<td class="cbar"><span class="cb"><i class="mid"></i></span></td>';
    /* worse to the left, better to the right (the column header); no direction: by the sign */
    const side = tone === "good" ? "r" : tone === "bad" ? "l" : ch.dir === "up" ? "r" : "l";
    return `<td class="cbar"><span class="cb"><i class="mid"></i><b class="${side} ${tone || "n"}" style="--w:${w.toFixed(1)}%"></b></span></td>`;
  }
  function chip(page, docId, old) {
    const n = parseInt(String(page || ""), 10);
    if (!Number.isFinite(n)) return "";
    return `<button class="cite${old ? " old" : ""}" data-doc="${docId}" data-page="${n}" title="${old ? "Earlier" : "This"} document, page ${n}">p. ${n}</button>`;
  }
  function rowHtml(r, row, i) {
    const ch = row.change, tone = row.tone || "";
    const why = row.good === "up" ? "More is better" : row.good === "down" ? "Less is better" : "";
    return `<tr class="xr" data-i="${i}"><td class="kpi">${esc(row.kpi)}</td>${valueCell(row.prev, "old")}${valueCell(row.cur)}
      <td class="num"><span class="cchg ${ch.dir === "flat" ? "flat" : tone || "n"}" title="${esc(why)}${ch.magnitude ? " · computed on the amounts" : ""}">${esc(ch.text)}</span></td>
      ${bar(ch, tone)}<td class="src">${chip(row.prev.page, r.prev, true)}${chip(row.cur.page, r.cur)}</td></tr>`;
  }
  const secRow = (name) => `<tr class="xsec"><td colspan="6"><span>${esc(name)}</span></td></tr>`;

  function paintTable(r, reveal) {
    const el = $("c-table");
    if (!el) return;
    if (!r.rows.length) {
      el.innerHTML = r.state === "failed" ? "" : `<div class="x-scroll c-scroll"><div class="x-skel">${Array.from({ length: 6 }, (_, i) => `<i style="--i:${i}"><b></b><b></b><b></b><b></b></i>`).join("")}</div></div>`;
      return;
    }
    let body = "", sec = null;
    r.rows.forEach((row, i) => {
      if (row.section && row.section !== sec) { sec = row.section; body += secRow(sec); }
      body += rowHtml(r, row, i);
    });
    el.innerHTML = `<div class="x-scroll c-scroll"><table class="xt ct" id="ct"><thead><tr><th>KPI</th><th class="num">${esc(per(r, "prev"))}</th>
      <th class="num">${esc(per(r, "cur"))}</th><th class="num">Change</th><th class="cbar-h"><span>◂ worse</span><span>better ▸</span></th><th>Sources</th></tr></thead><tbody>${body}</tbody></table></div>`;
    if (reveal) el.querySelectorAll("tbody tr").forEach((tr, i) => { tr.classList.add("rise"); tr.style.setProperty("--i", Math.min(i, 30)); });
  }
  function addRow(r, row, i) {
    const tb = document.querySelector("#ct tbody");
    if (!tb) { paintTable(r); paintPipe(r); paintFoot(r); return; }
    const prev = r.rows[i - 1];
    if (row.section && (!prev || prev.section !== row.section)) tb.insertAdjacentHTML("beforeend", secRow(row.section));
    tb.insertAdjacentHTML("beforeend", rowHtml(r, row, i));
    tb.lastElementChild.classList.add("in");
    paintPipe(r); paintFoot(r);
  }

  function paintFoot(r) {
    const el = $("c-foot");
    if (!el) return;
    if (!r.rows.length) { el.innerHTML = ""; return; }
    const good = r.rows.filter((x) => x.tone === "good").length, bad = r.rows.filter((x) => x.tone === "bad").length;
    const d = r.done;
    let cost = "";
    if (d && d.cached && d.first) {
      cost = `<span class="free">0 tokens now: kept from the first comparison</span><span>first run ${fmtInt.format((d.first.input_tokens || 0) + (d.first.output_tokens || 0))} tokens · ${fmtEur(d.first.cost)} · ${K().secs(d.first.seconds)}</span>`;
    } else if (d) {
      const ext = d.extract_tokens ? ` <em>+ ${fmtInt.format(d.extract_tokens)} to extract a table</em>` : "";
      cost = `<span><b>${fmtInt.format((d.input_tokens || 0) + (d.output_tokens || 0))}</b> tokens${ext}</span><span><b>${fmtEur(d.cost + (d.extract_cost || 0))}</b></span><span><b>${K().secs(d.seconds)}</b></span>`;
    }
    const mins = (window.KS && KS.minutes && KS.minutes.comparison) || 30;
    el.innerHTML = `<span class="ok"><b>${r.rows.length}</b> KPIs compared</span>`
      + (good || bad ? `<span><b class="g">${good}</b> better · <b class="b">${bad}</b> worse</span>` : "")
      + `<span class="code">${ICON.calc}Changes computed by code, not by the AI</span>`
      + (r.state === "ready" ? `<span class="saved">≈ ${fmtMinutes(mins)} of analyst work saved</span>` : "")
      + `<span class="sp"></span>${cost}`;
  }

  /* ---------- actions ---------- */
  function open(cur, prev) {
    C.view.set(cur, prev);
    Extract.paint();
  }
  function back(cur) {
    C.view.delete(cur);
    Extract.paint();
  }
  function onClick(ev) {
    const d = K().doc();
    if (!d) return;
    const c = ev.target.closest(".cite[data-page]");
    if (c) { Library.openViewer(c.dataset.doc || d.id, Number(c.dataset.page) || 1); return; }
    const b = ev.target.closest("[data-act]");
    if (!b) return;
    const prev = C.view.get(d.id), r = C.runs.get(keyOf(d.id, prev));
    const act = b.dataset.act;
    if (act === "cmp-back") back(d.id);
    else if (act === "cmp-retry" || act === "cmp-redo") run(d.id, prev, act === "cmp-redo");
    else if (act === "cmp-csv" && r) csv(r, d);
  }
  function csv(r, d) {
    const q = (v) => { const s = v == null ? "" : String(v); return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const head = ["section", "kpi", `${per(r, "prev")} value`, `${per(r, "prev")} unit`, `${per(r, "cur")} value`, `${per(r, "cur")} unit`,
      "change", "change_pct", "better_when", "previous_page", "current_page"];
    const lines = r.rows.map((x) => [x.section, x.kpi, x.prev.value, x.prev.unit, x.cur.value, x.cur.unit, x.change.text,
      x.change.pct ?? "", x.good, x.prev.page, x.cur.page]);
    const name = `${(d.issuer || "issuer").replace(/[^a-z0-9]+/gi, "_")}_${slug(per(r, "cur"))}_vs_${slug(per(r, "prev"))}.csv`;
    Extract.save(name, "text/csv;charset=utf-8", "﻿" + [head, ...lines].map((l) => l.map(q).join(",")).join("\r\n"));
  }
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "period";

  /* C: compare with the previous period, or back to the table. */
  document.addEventListener("keydown", (ev) => {
    if ($("page-library").hidden || !K().isShown() || ev.target.closest("input, textarea") || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const d = K().doc();
    if (!d) return;
    if (ev.key.toLowerCase() === "c") {
      if (C.view.get(d.id)) { back(d.id); return; }
      const first = candidates(d)[0];
      if (first && Extract.ready(d.id)) open(d.id, first.doc.id);
      else if (!first) toast("No earlier document of this kind to compare with.", true);
    } else if (ev.key === "Escape" && !ev.defaultPrevented && C.view.get(d.id) && !$("viewer").classList.contains("on")) {
      back(d.id);
    }
  });

  window.Compare = {
    picker,
    candidates,
    active: (id) => C.view.has(id),
    mount,
    open,
    back,
    shownWith: (id) => C.view.get(id),
    /* from the Auto Watch alert: show this comparison on Structured extraction */
    async show(cur, prev) {
      C.view.set(cur, prev);
      await Library.show("extract");
      await Library.select(cur);
    },
  };
})();
