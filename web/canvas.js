// The workflow canvas: a tree of the dataset choice, the steps, the decisions and the answer.

const C = { nodes: [], els: {}, paths: {}, host: null, world: null, svg: null, height: 320, shape: "", raf: 0, settle: 0 };
const SVG = "http://www.w3.org/2000/svg";

function planReady() {
  return !!S.workflow && S.workflow.decisions.every((d) => d.confirmed);
}

function buildGraph() {
  const nodes = [{ id: "dataset", kind: "dataset", parents: [] }];
  if (!S.workflow || !S.dataset) return nodes;
  const steps = activeSteps(S.workflow);
  const order = Object.fromEntries(steps.map((s, i) => [s.id, i]));
  const open = S.workflow.decisions.filter((d) => !d.confirmed).sort((a, b) => order[a.at] - order[b.at])[0];
  const shown = new Set();
  steps.forEach((step, i) => {
    let pending = false;
    if (open && i >= order[open.at]) {
      if (!open.options[open.selected].steps.some((s) => s.id === step.id)) return;   // hidden until confirmed
      pending = true;
    }
    let parents = step.inputs.filter((x) => shown.has(x));
    if (!parents.length) parents = ["dataset"];
    const decision = S.workflow.decisions.find((d) => d.at === step.id);
    if (decision) {
      nodes.push({ id: "d:" + decision.id, kind: "decision", decision, parents });
      parents = ["d:" + decision.id];
    }
    nodes.push({ id: step.id, kind: "step", step, number: i + 1, parents, pending });
    shown.add(step.id);
  });
  if (!open && steps.length) nodes.push({ id: "answer", kind: "answer", parents: [steps[steps.length - 1].id] });
  return nodes;
}

// ---------------------------------------------------------------- nodes

function pills(options, picked, needsConfirm, onPick, onConfirm) {
  return h("div", { class: "opts" }, options.map((label, i) => h("span", {
    class: "pill" + (i === picked ? " on" : ""),
    onclick: (e) => { e.stopPropagation(); onPick(i); },
  }, label, i === picked && needsConfirm
    ? h("button", { class: "ok", title: "Confirm", onclick: (e) => { e.stopPropagation(); onConfirm(); } }, "✓")
    : null)));
}

function nodeEl(node) {
  const stage = S.anim && S.anim.stages[S.anim.i];
  const open = stage && stage.node === node.id;
  const running = S.run && S.run.status === "running";
  let el;

  if (node.kind === "dataset") {
    const names = S.candidates.map((c) => c.dataset);
    const picked = S.candidates[S.pick];
    el = h("div", { class: "node choice" },
      h("div", { class: "head" }, h("span", { class: "qmark" }, "?"), "Which dataset?"),
      pills(names, S.pick, picked && picked.dataset !== S.dataset,
        (i) => { S.pick = i; select({ kind: "dataset" }); }, () => confirmDataset()));
    if (open) {
      el.classList.add("open", "source");
      const sources = S.run.answer.trace.sources;
      el.append(h("div", { class: "body" },
        h("div", { class: "chips" }, sources.map((source) => h("span", { class: "chip" }, source.table))),
        sources.slice(0, 2).map((source) => [
          sources.length > 1 ? h("div", { class: "cap" }, source.table) : null,
          grid(source.columns, source.rows.slice(0, 5).map((r) => r.v), source.rows.slice(0, 5).map((r) => r.c)),
        ])));
    }
  } else if (node.kind === "decision") {
    const d = node.decision;
    const picked = d.pick ?? d.selected;
    el = h("div", { class: "node choice" },
      h("div", { class: "head" }, h("span", { class: "qmark" }, "?"), d.question),
      pills(d.options.map((o) => o.label), picked, !d.confirmed || picked !== d.selected,
        (i) => { d.pick = i; select({ kind: "decision", id: d.id }); }, () => confirmDecision(d)));
    if (open) {
      el.classList.add("open");
      el.append(h("div", { class: "body" }, h("div", { class: "pair" }, d.options.map((o, i) =>
        h("div", { class: i === d.selected ? "on" : "other" },
          h("div", { class: "cap" }, (i === d.selected ? "✓ " : "") + o.label),
          o.preview ? grid(o.preview.columns, o.preview.rows) : null)))));
    }
  } else if (node.kind === "step") {
    const built = S.run && S.run.built[node.id];
    const state = [built ? "done" : "", built && built.warnings.length ? "warn" : "",
      running && S.run.step === node.id ? "now" : "", node.pending ? "dim" : ""].join(" ");
    if (open) {
      const frame = stage.frame;
      const counts = frame.in_total != null && frame.in_total !== frame.out_total
        ? `${short(frame.in_total)} → ${short(frame.out_total)} rows` : `${short(frame.out_total)} rows`;
      el = h("div", { class: "node step open " + state },
        h("div", { class: "bar" }, h("span", { class: "badge" }, node.number),
          h("span", { class: "label" }, node.step.title), h("span", { class: "count" }, counts)),
        h("div", { class: "body" }, miniTable(frame)));
    } else {
      el = h("div", { class: "node step " + state, title: node.step.description },
        h("span", { class: "badge" }, node.number), h("span", { class: "label" }, node.step.title));
      if (!running && !S.anim) {
        el.append(h("div", { class: "acts" },
          h("button", { title: "Add a step after this one", onclick: (e) => { e.stopPropagation(); select({ kind: "new", after: node.id }); } }, "+"),
          h("button", { title: "Delete this step", onclick: (e) => { e.stopPropagation(); deleteStep(node.id); } }, "×")));
      }
    }
  } else {
    const answer = S.run && S.run.answer;
    if (open) {
      el = h("div", { class: "node answer open done" },
        h("div", { class: "bar" }, h("span", { class: "label" }, "Answer"), h("span", { class: "count" }, plural(answer.total, "row"))),
        h("div", { class: "body" }, grid(answer.columns.slice(0, 6), answer.rows.slice(0, 6).map((r) => r.slice(0, 6)),
          answer.rows.slice(0, 6).map((_, i) => (i < 2 ? i : -1)))));
    } else {
      el = h("div", { class: "node answer" + (answer ? " done" : "") }, "Answer");
    }
  }

  const sel = S.selected;
  const selected = sel && sel.kind === node.kind && (node.kind === "dataset" || node.kind === "answer"
    || sel.id === (node.kind === "decision" ? node.decision.id : node.id));
  if (selected && !open) el.classList.add("sel");
  if (S.anim && !open) el.classList.add("faded");
  el.dataset.id = node.id;
  return el;
}

function clickNode(node) {
  const stage = S.anim && S.anim.stages[S.anim.i];
  if (stage && stage.node === node.id) return animToggle();   // the node that is playing: pause or resume
  if (node.kind === "dataset") select({ kind: "dataset" });
  else if (node.kind === "decision") select({ kind: "decision", id: node.decision.id });
  else if (node.kind === "step") select({ kind: "step", id: node.id });
  else select({ kind: "answer" });
}

// ---------------------------------------------------------------- layout

function place() {
  const depth = {};
  const rows = [];
  for (const n of C.nodes) {
    depth[n.id] = n.parents.length ? 1 + Math.max(...n.parents.map((p) => depth[p] ?? 0)) : 0;
    (rows[depth[n.id]] ||= []).push(n);
    n.w = n.el.offsetWidth;
    n.h = n.el.offsetHeight;
  }
  let y = 0;
  for (const row of rows.filter(Boolean)) {
    const total = row.reduce((sum, n) => sum + n.w, 0) + 28 * (row.length - 1);
    let x = -total / 2;
    for (const n of row) {
      const moved = S.moved[n.id] || { dx: 0, dy: 0 };
      n.x = x + moved.dx;
      n.y = y + moved.dy;
      if (n.snap) n.el.style.transition = "none";   // a node that opens or closes changes size in place
      n.el.style.left = n.x + "px";
      n.el.style.top = n.y + "px";
      if (n.snap) { void n.el.offsetWidth; n.el.style.transition = ""; n.snap = false; }
      x += n.w + 28;
    }
    y += Math.max(...row.map((n) => n.h)) + 38;
  }
  followEdges();
}

// Nodes glide to their place; the edges are redrawn on every frame until they have arrived.
function followEdges(ms = 650) {
  const until = performance.now() + ms;
  cancelAnimationFrame(C.raf);
  const tick = () => {
    drawEdges();
    if (performance.now() < until) C.raf = requestAnimationFrame(tick);
  };
  tick();
}

// Lay the nodes out again once rows inside the open node have finished folding away.
function settleLater() {
  clearTimeout(C.settle);
  C.settle = setTimeout(() => { if (S.anim && C.host.isConnected) place(); }, 560);
}

function bounds() {
  const xs = C.nodes.flatMap((n) => [n.x, n.x + n.w]);
  const ys = C.nodes.flatMap((n) => [n.y, n.y + n.h]);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

function drawEdges() {
  const byId = Object.fromEntries(C.nodes.map((n) => [n.id, n]));
  const stage = S.anim && S.anim.stages[S.anim.i];
  const ready = planReady();
  if (!C.svg.firstChild) {
    const marker = (name, fill) => `<marker id="arrow-${name}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="${fill}" stroke="none"/></marker>`;
    C.svg.innerHTML = `<defs>${marker("plain", "#c3c8d6")}${marker("ready", "#4a36d6")}${marker("done", "#1c9a55")}</defs>`;
    C.paths = {};
  }
  const seen = new Set();
  for (const n of C.nodes) {
    for (const p of n.parents.map((id) => byId[id]).filter(Boolean)) {
      const a = p.el, b = n.el;   // where the nodes are right now, also while they move
      const x1 = a.offsetLeft + a.offsetWidth / 2, y1 = a.offsetTop + a.offsetHeight;
      const x2 = b.offsetLeft + b.offsetWidth / 2, y2 = b.offsetTop - 2, mid = (y1 + y2) / 2;
      const built = S.run && (n.kind === "answer" ? S.run.answer : S.run.built[n.id] || (n.kind === "decision" && S.run.built[n.decision.at]));
      let kind = built ? "done" : ready && !n.pending ? "ready" : "plain";
      let cls = kind;
      if (stage) cls += stage.node === n.id ? " flow" : " dim";
      if (stage && stage.node === n.id) kind = "ready";
      const key = p.id + ">" + n.id;
      const path = (C.paths[key] ||= C.svg.appendChild(document.createElementNS(SVG, "path")));
      seen.add(key);
      if (path.getAttribute("class") !== cls) path.setAttribute("class", cls);
      path.setAttribute("marker-end", `url(#arrow-${kind})`);
      path.setAttribute("d", `M${x1} ${y1} C${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`);
    }
  }
  for (const key of Object.keys(C.paths)) {
    if (!seen.has(key)) { C.paths[key].remove(); delete C.paths[key]; }
  }
}

function applyView(glide) {
  C.world.classList.toggle("glide", !!glide);
  C.world.style.transform = `translate(${S.view.x}px, ${S.view.y}px) scale(${S.view.k})`;
}

function fit(glide) {
  const b = bounds();
  const width = C.host.clientWidth;
  const k = Math.min(1, (width - 60) / b.w, (C.height - 50) / b.h);
  S.view = { k, x: width / 2 - (b.x + b.w / 2) * k, y: Math.max(22, (C.height - b.h * k) / 2 - 10) - b.y * k };
  applyView(glide);
}

// Bring the playing node to the middle, leaving room for a part of the nodes above and below it
// so that they can be clicked.
function focusNode(id) {
  const n = C.nodes.find((x) => x.id === id);
  if (!n) return;
  const width = C.host.clientWidth;
  const above = n.parents.length ? 80 : 48;
  const below = C.nodes.some((x) => x.parents.includes(n.id)) ? 80 : 16;
  const room = C.height - above - below;
  const k = Math.min(1, (width - 60) / n.w, room / n.h);
  S.view = { k, x: width / 2 - (n.x + n.w / 2) * k, y: above + (room - n.h * k) / 2 - n.y * k };
  applyView(true);
}

function zoomBy(factor, cx, cy) {
  const k = Math.min(2, Math.max(0.3, S.view.k * factor));
  cx ??= C.host.clientWidth / 2;
  cy ??= C.height / 2;
  S.view.x = cx - (cx - S.view.x) * (k / S.view.k);
  S.view.y = cy - (cy - S.view.y) * (k / S.view.k);
  S.view.k = k;
  S.autofit = false;
  applyView(true);
}

// ---------------------------------------------------------------- rendering

function createPlan() {
  C.svg = document.createElementNS(SVG, "svg");
  C.svg.setAttribute("class", "edges");
  C.world = h("div", { class: "world" }, C.svg);
  C.host = h("div", { class: "canvas", id: "canvas" }, C.world,
    h("div", { class: "tools", id: "tools" }),
    h("div", { class: "zoom" },
      h("button", { title: "Zoom in", onclick: () => zoomBy(1.25) }, "+"),
      h("button", { title: "Zoom out", onclick: () => zoomBy(0.8) }, "−"),
      h("button", { title: "Fit", onclick: () => { S.autofit = true; fit(true); },
        html: '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M1 4V1h3M8 1h3v3M11 8v3H8M4 11H1V8"/></svg>' })),
    h("div", { class: "runbar", id: "runbar" }));
  attachPointer();
  return h("div", { class: "plan" }, h("h3", null, "Plan"), C.host);
}

function renderCanvas() {
  if (!C.host || !C.host.isConnected) return;
  C.nodes = buildGraph();
  // Nodes keep their element from one rendering to the next, so they can move and change smoothly.
  const before = C.els;
  C.els = {};
  for (const n of C.nodes) {
    const fresh = nodeEl(n);
    let el = before[n.id];
    if (el) {
      n.snap = el.classList.contains("open") !== fresh.classList.contains("open");
      el.className = fresh.className;
      el.title = fresh.title;
      el.replaceChildren(...fresh.childNodes);
    } else {
      el = fresh;
      el.classList.add("fresh");
      C.world.append(el);
    }
    n.el = C.els[n.id] = el;
  }
  for (const id of Object.keys(before)) if (!C.els[id]) before[id].remove();
  place();

  const running = S.run && S.run.status === "running";
  const b = bounds();
  C.height = S.anim   // one height for the whole animation, so the page holds still
    ? Math.round(Math.min(Math.max(window.innerHeight * 0.56, 360), 620))
    : Math.round(Math.max(230, Math.min(b.h + 96, window.innerHeight * 0.66)));
  C.host.style.height = C.height + "px";

  const shape = C.nodes.map((n) => n.id + ":" + n.h).join("|");
  const stage = S.anim && S.anim.stages[S.anim.i];
  if (stage) focusNode(stage.node);
  else if (S.autofit || shape !== C.shape) { S.autofit = true; fit(C.shape !== ""); }
  else applyView();
  C.shape = stage ? "" : shape;

  $("tools").replaceChildren(...[
    S.anim ? null : h("button", { onclick: () => { S.moved = {}; S.autofit = true; renderCanvas(); } }, "Tidy"),
    S.workflow && !running && !S.anim ? h("button", { onclick: () => select({ kind: "new", after: null }) }, "+ Step") : null,
  ].filter(Boolean));
  C.host.querySelector(".back")?.remove();
  if (S.anim) C.host.append(h("button", { class: "back", onclick: () => stopAnim() }, "✕ Back to plan"));

  const bar = $("runbar");
  if (running) {
    bar.replaceChildren(h("div", { class: "progress" }, h("span", { class: "spin" }), S.run.text || "Starting",
      h("button", { onclick: () => stopRun() }, "Stop")));
  } else if (planReady() && !(S.run && S.run.status === "done") && !S.anim) {
    bar.replaceChildren(h("button", { class: "run", onclick: () => runPlan() }, "▶ Run"));
  } else {
    bar.replaceChildren();
  }
}

function attachPointer() {
  let drag = null;
  C.host.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button, .pill, .tools, .zoom, .runbar")) return;
    const el = e.target.closest(".node");
    const node = el && C.nodes.find((n) => n.el === el);
    drag = { x: e.clientX, y: e.clientY, node, moved: false, view: { ...S.view }, start: node ? { ...(S.moved[node.id] || { dx: 0, dy: 0 }) } : null };
    C.host.setPointerCapture(e.pointerId);
  });
  C.host.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (drag.node && !S.anim) {
      C.host.classList.add("dragging");
      S.moved[drag.node.id] = { dx: drag.start.dx + dx / S.view.k, dy: drag.start.dy + dy / S.view.k };
      place();
    } else {
      C.host.classList.add("panning");
      S.view.x = drag.view.x + dx;
      S.view.y = drag.view.y + dy;
      S.autofit = false;
      applyView();
    }
  });
  const end = () => {
    if (drag && !drag.moved && drag.node) clickNode(drag.node);
    drag = null;
    C.host.classList.remove("panning", "dragging");
  };
  C.host.addEventListener("pointerup", end);
  C.host.addEventListener("pointercancel", () => { drag = null; C.host.classList.remove("panning", "dragging"); });
  C.host.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const box = C.host.getBoundingClientRect();
    zoomBy(e.deltaY < 0 ? 1.1 : 0.9, e.clientX - box.left, e.clientY - box.top);
  }, { passive: false });
}
