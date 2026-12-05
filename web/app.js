// Chat column and the actions that drive a session.

let planEl = null;
let shownItems = "";

function renderChat() {
  const chat = $("chat");
  const items = [];
  for (const item of S.history) items.push(bubble(item));
  if (!S.question) {
    if (!items.length) {
      items.push(h("div", { class: "empty" }, S.datasets.length
        ? `Ask a question about one of the ${S.datasets.length} datasets. You can browse them in the Data panel.`
        : "No datasets found. Put SQLite files into the databases folder and reload."));
    }
  } else {
    items.push(bubble({ role: "user", text: S.question }));
    if (S.candidates.length) items.push((planEl ||= createPlan()));
    for (const note of S.notes) items.push(bubble(note));
  }
  if (S.busy) items.push(h("div", { class: "status" }, h("span", { class: "spin" }), S.busy));
  chat.replaceChildren(...items);
  const signature = [S.history.length, S.question, S.notes.length, S.busy, S.candidates.length].join("|");
  if (signature !== shownItems) chat.scrollTop = chat.scrollHeight;   // follow new messages only
  shownItems = signature;

  const running = S.run && S.run.status === "running";
  $("ask-send").classList.toggle("stop", !!running);
  $("ask-input").placeholder = !S.question ? "Ask a data question…"
    : !S.dataset ? "Type your answer…"
    : S.run && S.run.status === "done" ? "Ask another question, or tell me what to change…"
    : "Tell me what to change in the plan…";
}

function bubble(item) {
  if (item.role === "answer") {
    return h("div", { class: "bubble answer", title: "Show how this answer was computed", onclick: item.live ? () => select({ kind: "answer" }) : null }, prose(item.text));
  }
  return h("div", { class: "bubble " + item.role }, item.text);
}

function render() {
  if (S.question && S.tab !== "details" && S.selected) setTab("details");
  renderChat();
  renderCanvas();
  renderDetails();
}

function fail(err) {
  S.busy = null;
  S.notes.push({ role: "error", text: err.message || String(err) });
  render();
}

// ---------------------------------------------------------------- selection

function select(sel) {
  stopAnim(true);
  S.selected = sel;
  if (S.tab !== "details") setTab("details");
  const done = S.run && S.run.status === "done";
  const animated = done && sel && (sel.kind === "answer" || (sel.kind === "step" && S.run.answer.trace.steps[sel.id]));
  if (animated) startAnim(sel.kind === "step" ? sel.id : null);   // a built step or the answer replays its rows
  else renderCanvas();
  renderDetails();
}

// ---------------------------------------------------------------- asking

function resetPlan() {
  stopRun();
  stopAnim(true);
  Object.assign(S, { candidates: [], pick: 0, dataset: null, tables: [], workflow: null, run: null, cache: {},
    selected: null, notes: [], moved: {}, autofit: true, preview: null });
}

async function ask(question) {
  if (S.question) {
    S.history.push({ role: "user", text: S.question });
    const answer = S.notes.find((n) => n.role === "answer");
    if (answer) S.history.push({ role: "answer", text: answer.text });
  }
  resetPlan();
  S.question = question;
  await retrieve(question);
}

async function retrieve(text) {
  S.busy = "Understanding the message";
  render();
  try {
    const reply = await api("retrieve", { question: text });
    S.candidates = reply.candidates;
    S.pick = 0;
    S.busy = null;
    S.selected = { kind: "dataset" };
    render();
  } catch (err) { fail(err); }
}

async function confirmDataset() {
  const picked = S.candidates[S.pick];
  if (!picked || S.busy) return;
  stopRun();
  stopAnim(true);
  Object.assign(S, { dataset: picked.dataset, tables: picked.tables, workflow: null, run: null, cache: {}, moved: {}, autofit: true });
  S.busy = "Drafting the plan";
  render();
  try {
    S.workflow = await api("draft", { question: S.question, dataset: S.dataset, tables: S.tables });
    S.busy = null;
    const first = S.workflow.decisions[0];
    S.selected = first ? { kind: "decision", id: first.id } : { kind: "dataset" };
    render();
  } catch (err) { fail(err); }
}

function planChanged() {
  stopRun();
  stopAnim(true);
  S.run = null;
  S.notes = S.notes.filter((n) => n.role !== "answer");
}

function confirmDecision(d) {
  const picked = d.pick ?? d.selected;
  if (picked !== d.selected || !d.confirmed) planChanged();
  d.selected = picked;
  d.confirmed = true;
  const next = S.workflow.decisions.find((x) => !x.confirmed);
  if (next) S.selected = { kind: "decision", id: next.id };
  S.autofit = true;
  render();
}

async function revise(instruction) {
  if (!S.workflow || S.busy) return;
  planChanged();
  S.busy = "Updating the plan";
  render();
  try {
    S.workflow = await api("revise", { question: S.question, dataset: S.dataset, tables: S.tables, workflow: S.workflow, instruction });
    S.busy = null;
    S.autofit = true;
    const steps = activeSteps(S.workflow);
    if (S.selected && S.selected.kind !== "dataset" && !steps.some((s) => s.id === S.selected.id)) S.selected = null;
    if (S.selected && S.selected.kind === "new") S.selected = null;
    render();
  } catch (err) { fail(err); }
}

// Remove a step and connect the steps that read it to what it read.
function deleteStep(id) {
  const w = S.workflow;
  if (w.steps.length < 2) return;
  planChanged();
  const rewire = (steps) => {
    const gone = steps.find((s) => s.id === id) || w.steps.find((s) => s.id === id);
    return steps.filter((s) => s.id !== id).map((s) => (s.inputs.includes(id)
      ? { ...s, inputs: [...new Set(s.inputs.flatMap((x) => (x === id ? gone.inputs : [x])))] } : s));
  };
  for (const d of w.decisions) {
    d.options.forEach((o) => { o.steps = rewire(o.steps); });
    if (d.at === id) d.at = d.options[0].steps[0] && d.options[0].steps[0].id;
  }
  w.decisions = w.decisions.filter((d) => d.at);
  w.steps = rewire(w.steps);
  if (S.selected && S.selected.id === id) S.selected = null;
  S.autofit = true;
  render();
}

// ---------------------------------------------------------------- running

async function runPlan() {
  if (!planReady() || (S.run && S.run.status === "running")) return;
  stopAnim(true);
  const steps = activeSteps(S.workflow);
  const control = new AbortController();
  S.run = { status: "running", built: {}, answer: null, text: "Starting", step: null, control };
  S.notes = S.notes.filter((n) => n.role !== "answer" && n.role !== "error");
  const run = S.run;
  render();
  try {
    const response = await fetch("/api/run", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: control.signal,
      body: JSON.stringify({ question: S.question, dataset: S.dataset, steps, cache: S.cache }),
    });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line.trim()) onRunEvent(run, JSON.parse(line));
    }
    if (run.status === "running") throw new Error("The run ended before it produced an answer.");
  } catch (err) {
    if (S.run !== run) return;
    run.status = "stopped";
    if (err.name !== "AbortError") S.notes.push({ role: "error", text: err.message });
    render();
  }
}

function onRunEvent(run, event) {
  if (S.run !== run) return;
  if (event.type === "status") {
    run.text = event.text;
    run.step = event.step;
    if (event.step && !S.selected) S.selected = { kind: "step", id: event.step };
  } else if (event.type === "step") {
    run.built[event.step] = event;
    S.cache[event.step] = { sql: event.sql, signature: event.signature };
  } else if (event.type === "answer") {
    run.status = "done";
    run.answer = event;
    run.step = null;
    S.notes.push({ role: "answer", text: event.summary, live: true });
    S.selected = { kind: "answer" };
    render();
    return;
  } else if (event.type === "error") {
    run.status = "stopped";
    S.notes.push({ role: "error", text: event.message });
    render();
    return;
  }
  renderCanvas();
  if (S.selected && S.selected.kind === "step") renderDetails();
}

function stopRun() {
  if (S.run && S.run.status === "running") {
    S.run.control.abort();
    S.run.status = "stopped";
    render();
  }
}

// ---------------------------------------------------------------- the input

async function send(text) {
  if (S.busy) return;
  try {
    if (!S.question) return await ask(text);
    if (!S.dataset) {
      const match = S.candidates.findIndex((c) => text.toLowerCase().includes(c.dataset.toLowerCase()));
      if (match >= 0) { S.pick = match; return await confirmDataset(); }
      return await retrieve(`${S.question}\n(The analyst adds: ${text})`);
    }
    if (S.run && S.run.status === "done") {
      S.busy = "Understanding the message";
      renderChat();
      const { kind } = await api("route", { question: S.question, message: text });
      S.busy = null;
      if (kind === "question") return await ask(text);
    }
    if (S.workflow) return await revise(text);
    return await ask(text);
  } catch (err) { fail(err); }
}

$("ask").addEventListener("submit", (e) => {
  e.preventDefault();
  if (S.run && S.run.status === "running") return stopRun();
  const input = $("ask-input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  send(text);
});

$("new-session").addEventListener("click", () => {
  resetPlan();
  Object.assign(S, { question: null, history: [], busy: null });
  render();
});

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.tab === "data" && S.tab === "data") S.data = { dataset: null, table: null };
  setTab(b.dataset.tab);
}));

window.addEventListener("resize", () => renderCanvas());

(async function start() {
  try { S.datasets = await api("datasets"); } catch (err) { S.notes.push({ role: "error", text: err.message }); }
  render();
  setTab(S.question ? "details" : "data");
})();
