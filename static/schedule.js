"use strict";
/* Mission control: the automation panel (schedule or Auto Watch). A concept preview: the
   choices are kept in this browser and shown in the toolbar, nothing runs by itself.
   Uses app.js helpers ($, esc, fmtInt, toast) and window.KS (the parameters file). */
(function () {
  const KEY = "bx-schedule";
  const DEF = { mode: "manual", freq: "daily", time: "07:00", days: ["Mon"], watch: "1h", season: true, autodl: true,
    alerts: { teams: true, email: false }, sites: {} };
  const FREQ = { hourly: "Every hour", daily: "Every day", weekly: "Every week", monthly: "Every month" };
  const WATCH = { "15m": ["15 min", 2880, 0.25], "1h": ["1 hour", 720, 1], "6h": ["6 hours", 120, 6], "24h": ["24 hours", 30, 24] };
  const PER_MONTH = { hourly: 720, daily: 30, weekly: 4.3, monthly: 1, off: 0 };
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const SITE_OPTS = [["default", "Follow the plan"], ["watch", "Auto Watch"], ["hourly", "Hourly"], ["daily", "Daily"], ["weekly", "Weekly"], ["monthly", "Monthly"], ["off", "Manual only"]];
  const ICON = {
    clock: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    hand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11m0-1.5v-1a1.5 1.5 0 0 1 3 0V11m0-1a1.5 1.5 0 0 1 3 0v4.5a6 6 0 0 1-6 6h-.5a6 6 0 0 1-4.8-2.4L4.2 15a1.5 1.5 0 0 1 2.4-1.8L8 15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    cal: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3.5 10h17M8 3v4M16 3v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    radar: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12" r="4.5" fill="none" stroke="currentColor" stroke-width="1.6" opacity=".6"/><path d="M12 12l6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/></svg>',
    x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
    bell: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  function load() {
    try { return { ...clone(DEF), ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch (e) { return clone(DEF); }
  }
  let saved = load(), draft = clone(saved);
  let alert; /* the newest kept comparison, for the alert preview (undefined: not asked yet) */
  const rows = () => (window.KS && KS.sheet && KS.sheet.rows) || [];

  /* ---------- the rhythm of one site ---------- */
  function rhythm(cfg, row) {
    const own = cfg.sites[row.id] || "default";
    if (own !== "default") return own;
    return cfg.mode === "watch" ? "watch" : cfg.mode === "schedule" ? cfg.freq : "off";
  }
  function perMonth(cfg, r) {
    if (r === "watch") return WATCH[cfg.watch][1];
    if (r === "weekly") return PER_MONTH.weekly * Math.max(1, cfg.days.length);
    return PER_MONTH[r] || 0;
  }
  function nextRun(cfg, r, now) {
    const [h, m] = cfg.time.split(":").map(Number);
    const at = new Date(now); at.setSeconds(0, 0);
    if (r === "off") return null;
    if (r === "watch") { const step = WATCH[cfg.watch][2] * 3600e3; return new Date(Math.ceil(now / step) * step); }
    if (r === "hourly") { at.setMinutes(m, 0, 0); if (at <= now) at.setHours(at.getHours() + 1); return at; }
    at.setHours(h, m, 0, 0);
    if (r === "daily") { if (at <= now) at.setDate(at.getDate() + 1); return at; }
    if (r === "weekly") {
      const want = new Set((cfg.days.length ? cfg.days : ["Mon"]).map((d) => (DAYS.indexOf(d) + 1) % 7));
      for (let i = 0; i < 8; i++) { const c = new Date(at); c.setDate(at.getDate() + i); if (want.has(c.getDay()) && c > now) return c; }
    }
    if (r === "monthly") { at.setDate(1); if (at <= now) at.setMonth(at.getMonth() + 1); return at; }
    return null;
  }
  const fmtNext = (d) => !d ? "On demand" : d.toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  function label(cfg) {
    if (cfg.mode === "watch") return ["watch", `Auto Watch · every ${WATCH[cfg.watch][0]}`];
    if (cfg.mode === "schedule") {
      const when = cfg.freq === "hourly" ? "" : ` at ${cfg.time}`;
      const days = cfg.freq === "weekly" ? ` · ${(cfg.days.length ? cfg.days : ["Mon"]).join(", ")}` : "";
      return ["sched", `${FREQ[cfg.freq]}${days}${when}`];
    }
    return ["manual", "Manual runs"];
  }

  /* ---------- toolbar chip ---------- */
  function paintChip() {
    const [cls, text] = label(saved);
    const n = rows().filter((r) => rhythm(saved, r) !== "off").length;
    $("sched-chip").className = "sched-chip m-" + cls;
    $("sched-chip").innerHTML = `${cls === "watch" ? '<i class="radar"></i>' : cls === "sched" ? ICON.cal : ICON.clock}<b>${esc(text)}</b>${cls !== "manual" && rows().length ? `<span>${n} of ${rows().length} sites</span>` : "<span>Automate</span>"}`;
  }

  /* ---------- the alert the team receives (Auto Watch) ---------- */
  async function loadAlert() {
    const r = await fetch("/api/library/compares/latest").then((x) => x.json()).catch(() => null);
    alert = r ? r.compare : null;
    if ($("sched").classList.contains("on") && draft.mode === "watch") render();
  }
  const noCite = (t) => String(t || "").replace(/\s*\[(?:p|pp|page|pages)\.?\s*[^\]]*\]/gi, "");
  function alertCard(c) {
    if (alert === undefined) return '<div class="al-card wait"></div>';
    if (!alert) {
      return `<p class="why-free">On a new report, Brix Collect sends <b>what changed</b> since the previous one. Compare two reports once on Structured extraction (key C) to preview the alert here.</p>`;
    }
    const a = alert, via = c.alerts.teams ? "Teams" : c.alerts.email ? "E-mail" : "Brix";
    const fmt = (s) => `${window.Extract ? Extract.num(s.value) : s.value}<small>${esc(s.unit || "")}</small>`;
    const rows = a.rows.slice(0, 3).map((r) => `<div><span>${esc(r.kpi)}</span><b>${fmt(r.cur)}</b><i class="cchg ${r.change.dir === "flat" ? "flat" : r.tone || "n"}">${esc(r.change.text)}</i></div>`).join("");
    const time = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    return `<div class="al-card">
      <div class="al-top"><svg viewBox="0 0 32 32" aria-hidden="true"><rect x="20.5" y="13" width="11" height="6" rx="1.5" fill="currentColor" transform="rotate(45 16 16)"/><rect x="20.5" y="13" width="11" height="6" rx="1.5" fill="currentColor" transform="rotate(135 16 16)"/><rect x="20.5" y="13" width="11" height="6" rx="1.5" fill="currentColor" transform="rotate(225 16 16)"/><rect x="20.5" y="13" width="11" height="6" rx="1.5" fill="currentColor" transform="rotate(315 16 16)"/><rect x="13" y="13" width="6" height="6" rx="1" style="fill: var(--bx-accent)" transform="rotate(45 16 16)"/></svg><b>Brix Collect</b><span>${via} · ${time}</span><em>New document</em></div>
      <div class="al-title">${esc(a.cur.issuer_name)} published <b>${esc(a.cur.title)}</b>${a.periods.cur ? ` · ${esc(a.periods.cur)}` : ""}</div>
      <p class="al-head">${esc(noCite(a.brief.headline))}</p>
      <div class="al-rows">${rows}</div>
      <div class="al-foot"><span>vs ${esc(a.periods.prev)} · ${a.count} KPIs compared · changes computed by code, each traced to its page</span>
        <button class="btn primary" data-act="alert-open">Open in Brix</button></div>
    </div>`;
  }
  async function openAlert() {
    if (!alert || !window.Compare) return;
    close();
    if (typeof showPage === "function") showPage("extract");
    await Compare.show(alert.cur.id, alert.prev.id);
  }

  /* ---------- drawer ---------- */
  function seg(name, opts, value) {
    return `<div class="seg" role="group">${opts.map(([v, t]) => `<button data-set="${name}" data-v="${v}" aria-pressed="${v === value}">${t}</button>`).join("")}</div>`;
  }
  const toggle = (name, on, title, sub) => `<label class="tgl"><input type="checkbox" data-set="${name}" ${on ? "checked" : ""}><i></i><span><b>${title}</b>${sub ? `<small>${sub}</small>` : ""}</span></label>`;

  function render() {
    const c = draft;
    const modes = [
      ["manual", ICON.hand, "Manual", "Run on demand from this screen, as today."],
      ["schedule", ICON.cal, "Scheduled", "Every site on a fixed rhythm: daily, weekly…"],
      ["watch", ICON.radar, "Auto Watch", "Brix Collect watches each site and collects a document the moment it is published."],
    ];
    let opts = "";
    if (c.mode === "schedule") {
      opts = `<div class="opt"><span class="cap">How often</span>${seg("freq", [["hourly", "Hourly"], ["daily", "Daily"], ["weekly", "Weekly"], ["monthly", "Monthly"]], c.freq)}</div>
        ${c.freq === "weekly" ? `<div class="opt"><span class="cap">On</span><div class="seg days">${DAYS.map((d) => `<button data-day="${d}" aria-pressed="${c.days.includes(d)}">${d}</button>`).join("")}</div></div>` : ""}
        ${c.freq !== "hourly" ? `<div class="opt"><span class="cap">At</span>${seg("time", ["06:00", "07:00", "12:00", "18:00", "22:00"].map((t) => [t, t]), c.time)}</div>` : ""}`;
    } else if (c.mode === "watch") {
      opts = `<div class="opt"><span class="cap">Look for new documents every</span>${seg("watch", Object.entries(WATCH).map(([k, v]) => [k, v[0]]), c.watch)}</div>
        <div class="opt tgls">
          ${toggle("season", c.season, "Closer watch in results weeks", "Every 5 minutes around each issuer's publication dates")}
          ${toggle("autodl", c.autodl, "Collect new documents at once", "Download, check and file them in the library")}
        </div>
        <div class="opt"><span class="cap">${ICON.bell}Tell the team</span><div class="seg">${["teams", "email"].map((k) => `<button data-alert="${k}" aria-pressed="${!!c.alerts[k]}">${k === "teams" ? "Teams" : "E-mail"}</button>`).join("")}</div></div>
        <p class="why-free">A check reads the issuer's listing page only: a few kilobytes, <b>zero AI calls</b>. ${esc((window.KS && KS.ai) || "AI")} is called only if the site has changed.</p>`;
    } else {
      opts = `<p class="why-free">Runs start when someone presses <b>Run</b> or <b>Run all</b>. Pick Scheduled or Auto Watch to let Brix Collect collect on its own.</p>`;
    }
    const list = rows();
    const now = Date.now();
    const total = list.reduce((a, r) => a + perMonth(c, rhythm(c, r)), 0);
    const sites = list.length
      ? list.map((r) => {
        const rh = rhythm(c, r);
        return `<div class="srow"><span class="sname">${esc(r.name)}${r.private ? ' <em>private</em>' : ""}</span>
          <select data-site="${esc(r.id)}">${SITE_OPTS.map(([v, t]) => `<option value="${v}" ${(c.sites[r.id] || "default") === v ? "selected" : ""}>${t}</option>`).join("")}</select>
          <span class="snext ${rh === "watch" ? "w" : ""}">${rh === "watch" ? "Watching" : esc(fmtNext(nextRun(c, rh, now)))}</span></div>`;
      }).join("")
      : `<p class="why-free">Load the parameters file to set a rhythm per site.</p>`;
    $("sched").innerHTML = `
      <div class="sd-head">
        <div><h2>Automation</h2><p>When should Brix Collect run, without anyone pressing Run?</p></div>
        <span class="preview" title="Shown for the kick-off: in this demo, runs stay manual">Preview</span>
        <button class="sd-x" data-act="close" title="Close (Esc)">${ICON.x}</button>
      </div>
      <div class="sd-body">
        <div class="modes">${modes.map(([k, ic, t, s]) => `<button class="mcard${c.mode === k ? " on" : ""} ${k}" data-mode="${k}">${ic}<b>${t}</b><span>${s}</span>${k === "watch" ? '<em>Recommended</em>' : ""}</button>`).join("")}</div>
        <div class="opts">${opts}</div>
        ${c.mode === "watch" ? `<div class="sec"><span class="cap">${ICON.bell}What the team receives</span>${alertCard(c)}</div>` : ""}
        <div class="sec"><span class="cap">Next 7 days</span>${timeline(c, list, now)}</div>
        <div class="sec"><span class="cap">Per site</span><div class="sites">${sites}</div></div>
      </div>
      <div class="sd-foot">
        <div class="tot"><b>${fmtInt.format(Math.round(total))}</b><span>checks a month</span></div>
        <div class="tot"><b class="g">0</b><span>AI calls while sites do not change</span></div>
        <div class="spacer"></div>
        <button class="btn" data-act="close">Cancel</button>
        <button class="btn primary" data-act="save">Save automation</button>
      </div>`;
  }

  function timeline(c, list, now) {
    const start = new Date(now); start.setHours(0, 0, 0, 0);
    const span = 7 * 864e5;
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(start); d.setDate(d.getDate() + i); return d; });
    const head = `<div class="tl-days"><span></span>${days.map((d) => `<span>${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric" })}</span>`).join("")}</div>`;
    const nowPct = ((now - start) / span) * 100;
    const shown = list.slice(0, 7);
    const lines = shown.map((r) => {
      const rh = rhythm(c, r);
      let marks = "";
      if (rh === "watch") marks = `<i class="wline" style="left:${nowPct}%"></i>`;
      else if (rh === "hourly") marks = `<i class="hline" style="left:${nowPct}%"></i>`;
      else if (rh !== "off") {
        let t = nextRun(c, rh, now);
        for (let k = 0; t && t - start < span && k < 14; k++) {
          marks += `<i class="dot" style="left:${((t - start) / span) * 100}%"></i>`;
          const n = new Date(t); n.setSeconds(n.getSeconds() + 1);
          t = nextRun(c, rh, n);
        }
      }
      return `<div class="tl-row"><span>${esc(r.name)}</span><div class="tl-track"><i class="now" style="left:${nowPct}%"></i>${marks}</div></div>`;
    }).join("");
    const more = list.length > shown.length ? `<div class="tl-more">+ ${list.length - shown.length} more sites</div>` : "";
    return `<div class="tl7">${head}${lines || '<div class="tl-row"><span>—</span><div class="tl-track"></div></div>'}${more}</div>`;
  }

  /* ---------- events ---------- */
  function open() { draft = clone(saved); render(); $("sched").classList.add("on"); $("sched").setAttribute("aria-hidden", "false"); loadAlert(); }
  function close() { $("sched").classList.remove("on"); $("sched").setAttribute("aria-hidden", "true"); }
  function save() {
    saved = clone(draft);
    try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch (e) { /* private window: kept for this visit */ }
    paintChip(); close();
    const [, text] = label(saved);
    toast(saved.mode === "manual" ? "Automation off: runs stay manual." : `Automation saved: ${text}. Preview only, runs stay manual in this demo.`);
  }

  function init() {
    const chip = document.createElement("button");
    chip.id = "sched-chip"; chip.className = "sched-chip"; chip.title = "Automation: schedule or Auto Watch (S)";
    $("export").before(chip);
    chip.addEventListener("click", open);
    const box = document.createElement("aside");
    box.id = "sched"; box.className = "sched"; box.setAttribute("aria-hidden", "true"); box.setAttribute("aria-label", "Automation");
    document.querySelector(".app").appendChild(box);
    box.addEventListener("click", (ev) => {
      const b = ev.target.closest("button");
      if (!b) return;
      if (b.dataset.act === "close") return close();
      if (b.dataset.act === "save") return save();
      if (b.dataset.act === "alert-open") return openAlert();
      if (b.dataset.mode) draft.mode = b.dataset.mode;
      else if (b.dataset.set) draft[b.dataset.set] = b.dataset.v;
      else if (b.dataset.day) { const d = b.dataset.day; draft.days = draft.days.includes(d) ? draft.days.filter((x) => x !== d) : [...draft.days, d]; }
      else if (b.dataset.alert) draft.alerts[b.dataset.alert] = !draft.alerts[b.dataset.alert];
      else return;
      render();
    });
    box.addEventListener("change", (ev) => {
      const t = ev.target;
      if (t.dataset.site) draft.sites[t.dataset.site] = t.value;
      else if (t.type === "checkbox") draft[t.dataset.set] = t.checked;
      render();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.target.closest("input, textarea, select") || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const on = box.classList.contains("on");
      if (ev.key === "Escape" && on) close();
      else if (ev.key.toLowerCase() === "s" && !$("page-mission").hidden) on ? close() : open();
    });
    paintChip();
  }
  init();
  window.Schedule = { open, close, refresh: paintChip };
})();
