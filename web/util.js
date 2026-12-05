// Shared state and small helpers.

const S = {
  datasets: [],
  history: [],        // earlier questions and answers of this session
  question: null,
  candidates: [],     // datasets retrieved for the question
  pick: 0,            // candidate being inspected
  dataset: null,      // confirmed dataset
  tables: [],         // tables the plan reads in detail
  workflow: null,     // { steps, decisions }
  run: null,          // { status, built, answer, text, step }
  cache: {},          // SQL of steps that were already built
  selected: null,     // what the details panel shows
  anim: null,         // animation player
  busy: null,         // status text while the agent works
  notes: [],          // messages below the plan
  view: { x: 0, y: 0, k: 1 },
  moved: {},          // nodes dragged by hand
  autofit: true,
  tab: "details",
  data: { dataset: null, table: null },
  preview: null,      // table whose example rows are shown for the inspected dataset
  showSql: false,
  speed: 1,           // playback speed of the animations
};

const COLORS = ["#4a36d6", "#0d9488", "#d97706", "#db2777", "#2563eb", "#65a30d", "#9333ea", "#dc2626"];
const color = (c) => (c == null || c < 0 ? "transparent" : COLORS[c % COLORS.length]);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "html") el.innerHTML = value;
    else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key in el && key !== "list") el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const $ = (id) => document.getElementById(id);
const esc = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const num = (n) => (n == null ? "?" : Number(n).toLocaleString("en-US"));
const short = (n) => (n == null ? "?" : n >= 10000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1) + "k" : num(n));
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? "" : "s"}`;

function bytes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + " GB";
  if (n >= 1e6) return Math.round(n / 1e6) + " MB";
  return Math.max(1, Math.round(n / 1e3)) + " KB";
}

async function api(path, body) {
  const response = await fetch("/api/" + path, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let detail = response.statusText;
    try { detail = (await response.json()).detail || detail; } catch (_) { /* keep the status text */ }
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return response.json();
}

// The steps as they run: the selected reading of each decision replaces the steps it rewrites.
function activeSteps(workflow) {
  const chosen = {};
  for (const d of workflow.decisions) for (const s of d.options[d.selected].steps) chosen[s.id] = s;
  return workflow.steps.map((s) => chosen[s.id] || s);
}

function cell(value, extra) {
  if (value == null) return h("td", { class: "null " + (extra || "") }, "");
  const isNumber = typeof value === "number";
  const text = isNumber && !Number.isInteger(value) ? String(+value.toFixed(4)) : String(value);
  return h("td", { class: (isNumber ? "num " : "") + (extra || ""), title: String(value) }, text);
}

// A plain table of rows. `bars` gives an optional color per row.
function grid(columns, rows, bars) {
  return h("table", { class: "grid" },
    h("thead", null, h("tr", null, bars ? h("th", { class: "bar" }) : null, columns.map((c) => h("th", null, c)))),
    h("tbody", null, rows.map((row, i) => h("tr", null,
      bars ? h("td", { class: "bar", style: { background: color(bars[i]) } }) : null,
      row.map((v) => cell(v))))));
}

// Minimal formatting for the answer text: paragraphs, "- " lists and **bold**.
function prose(text) {
  const out = h("div", { class: "prose" });
  let list = null;
  for (const line of String(text || "").split("\n")) {
    const html = esc(line.replace(/^\s*[-*•]\s+/, "")).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
    if (/^\s*[-*•]\s+/.test(line)) {
      if (!list) out.append((list = h("ul")));
      list.append(h("li", { html }));
    } else if (line.trim()) {
      list = null;
      out.append(h("p", { html }));
    }
  }
  return out;
}

const KEYWORDS = "select|from|where|group by|order by|having|limit|offset|join|left|right|inner|outer|cross|on|as|with|" +
  "and|or|not|in|is|null|like|between|case|when|then|else|end|distinct|union|all|except|intersect|over|partition by|" +
  "asc|desc|sum|count|avg|min|max|round|cast|coalesce|exists|using";

function sqlHtml(sql) {
  const pattern = new RegExp(`('(?:[^']|'')*')|\\b(\\d+(?:\\.\\d+)?)\\b|\\b(${KEYWORDS})\\b`, "gi");
  return esc(sql).replace(pattern, (m, str, lit, kw) =>
    str ? `<span class="str">${str}</span>` : lit ? `<span class="lit">${lit}</span>` : `<span class="kw">${kw.toUpperCase()}</span>`);
}

function codeBlock(name, sql) {
  const copy = h("button", { onclick: () => { navigator.clipboard?.writeText(sql); copy.textContent = "copied"; } }, "copy");
  return h("div", { class: "code" }, h("div", { class: "name" }, name, copy), h("pre", { html: sqlHtml(sql) }));
}
