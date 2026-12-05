// Data transformation animations: the traced rows are replayed on the workflow, stage by stage.

const PHASE_MS = 1400;

// The table inside an expanded step. Phases are applied to it as classes.
function miniTable(frame) {
  const mini = h("div", { class: "mini" + (frame.mode === "row" ? "" : " filled") });
  const isNew = (c) => frame.new.includes(c);
  const head = (columns, tag) => h("thead", null, h("tr", null, h("th", { class: "bar" }), tag ? h("th", { class: "tag" }) : null,
    columns.map((c) => h("th", { class: isNew(c) ? "new" : "" }, c))));

  if (frame.mode === "row") {
    mini.append(h("table", { class: "grid" }, head(frame.columns, true),
      h("tbody", null, frame.rows.map((row) => h("tr", { class: row.status },
        h("td", { class: "bar", style: { background: color(row.c) } }),
        h("td", { class: "tag" }, h("span", { class: row.status }, row.status.toUpperCase())),
        row.v.map((v, i) => cell(v, isNew(frame.columns[i]) ? "new" : "")))))));
    return mini;
  }
  const input = frame.input;
  if (input.rows.length) {   // wrapped so that it can fold away once the rows have merged
    mini.append(h("div", { class: "fold" }, h("div", null, h("table", { class: "grid before" },
      h("thead", null, h("tr", null, h("th", { class: "bar" }), input.columns.map((c) => h("th", null, c)))),
      h("tbody", null, input.rows.map((row) => h("tr", { "data-to": row.to },
        h("td", { class: "bar", style: { background: color(row.c) } }), row.v.map((v) => cell(v)))))))));
  }
  mini.append(h("table", { class: "grid after" }, head(frame.columns, false),
    h("tbody", null, frame.rows.map((row) => h("tr", null,
      h("td", { class: "bar", style: { background: color(row.c) } }),
      row.v.map((v, i) => cell(v, isNew(frame.columns[i]) ? "new" : "")))))));
  return mini;
}

// Rows of a group fly into the output row that carries their aggregate.
function flyRows(mini) {
  const box = mini.getBoundingClientRect();
  const scale = box.width / mini.offsetWidth || 1;
  const targets = mini.querySelectorAll(".after tbody tr");
  mini.querySelectorAll(".before tbody tr").forEach((row) => {
    const target = targets[Number(row.dataset.to)];
    if (!target) return;
    const from = row.getBoundingClientRect(), to = target.getBoundingClientRect();
    const ghost = h("div", { class: "ghost-row", style: {
      top: (from.top - box.top) / scale + "px",
      background: row.querySelector(".bar").style.background, opacity: "0.28",
    } });
    mini.append(ghost);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      ghost.style.transform = `translateY(${(to.top - from.top) / scale}px)`;
      ghost.style.opacity = "0";
    }));
    setTimeout(() => ghost.remove(), 800);
  });
}

function applyPhase(animate) {
  const a = S.anim;
  const stage = a && a.stages[a.i];
  const mini = C.world && C.world.querySelector(".node.open .mini");
  if (!stage || !mini) return;
  const done = new Set(stage.phases.slice(0, a.p + 1).map((p) => p.do));
  const before = mini.classList.contains("merged");
  mini.classList.toggle("marked", done.has("mark"));
  mini.classList.toggle("pruned", done.has("drop"));
  mini.classList.toggle("filled", stage.frame.mode !== "row" || done.has("fill") || !stage.frame.new.length);
  mini.classList.toggle("merged", done.has("merge") || done.has("swap"));
  mini.classList.toggle("swapped", done.has("swap"));
  if (animate && done.has("merge") && !before) flyRows(mini);
  settleLater();
}

// ---------------------------------------------------------------- stages

const trim = (text) => String(text).replace(/[.\s]+$/, "");

function buildStages(onlyStep) {
  const steps = activeSteps(S.workflow);
  const trace = S.run.answer.trace;
  const stepStage = (step, i) => ({
    kind: "step", node: step.id, over: "Step " + (i + 1), title: step.description, sub: step.purpose,
    frame: trace.steps[step.id], phases: trace.steps[step.id].phases,
  });
  if (onlyStep) {
    const i = steps.findIndex((s) => s.id === onlyStep);
    return [stepStage(steps[i], i)];
  }
  const candidate = S.candidates.find((c) => c.dataset === S.dataset) || {};
  const tables = trace.sources.map((s) => s.table);
  const followed = trace.sources.reduce((n, s) => n + s.rows.filter((r) => r.c >= 0).length, 0);
  const stages = [{
    kind: "dataset", node: "dataset", over: "Dataset", title: S.dataset, sub: candidate.answer || "",
    phases: [
      { text: `the answer starts from the ${S.dataset} dataset` },
      { text: `the workflow reads ${plural(tables.length, "table")}: ${tables.join(", ")}` },
      { text: `${plural(followed, "example row")} ${followed === 1 ? "is" : "are"} followed through every step, each group in its own color` },
    ],
  }];
  steps.forEach((step, i) => {
    const d = S.workflow.decisions.find((x) => x.at === step.id);
    if (d) {
      const chosen = d.options[d.selected], other = d.options[1 - d.selected];
      stages.push({
        kind: "choice", node: "d:" + d.id, over: "Choice", title: d.question,
        sub: `Read as “${chosen.label}”: ${trim(chosen.effect)}. The other reading, “${other.label}”: ${trim(other.effect)}.`,
        phases: [{ text: `the plan follows “${chosen.label}”` }],
      });
    }
    stages.push(stepStage(step, i));
  });
  stages.push({
    kind: "answer", node: "answer", over: "Answer", title: "The answer", sub: "", summary: S.run.answer.summary,
    phases: [{ text: `${plural(S.run.answer.total, "row")} answer${S.run.answer.total === 1 ? "s" : ""} the question` }],
  });
  return stages;
}

// ---------------------------------------------------------------- playback

function startAnim(onlyStep) {
  clearTimeout(S.anim && S.anim.timer);
  S.anim = { stages: buildStages(onlyStep), single: !!onlyStep, i: 0, p: 0, playing: true, speed: S.speed, timer: null };
  const plan = C.host.closest(".plan");
  plan.parentElement.scrollTop = plan.offsetTop - plan.parentElement.offsetTop - 8;   // keep the canvas in view
  showStage();
}

function stopAnim(quiet) {
  if (!S.anim) return;
  clearTimeout(S.anim.timer);
  S.anim = null;
  S.autofit = true;
  if (!quiet) { renderCanvas(); renderDetails(); }
}

function schedule() {
  const a = S.anim;
  clearTimeout(a.timer);
  if (a.playing) a.timer = setTimeout(advance, PHASE_MS / a.speed);
}

function showStage() {
  renderCanvas();
  applyPhase(false);
  renderPlayer();
  schedule();
}

function showPhase() {
  applyPhase(true);
  renderPlayer();
  schedule();
}

function advance() {
  const a = S.anim;
  if (!a) return;
  if (a.p < a.stages[a.i].phases.length - 1) { a.p += 1; showPhase(); }
  else if (a.i < a.stages.length - 1) { a.i += 1; a.p = 0; showStage(); }
  else { a.playing = false; renderPlayer(); }
}

function animStep(delta) {
  const a = S.anim;
  if (!a) return;
  if (a.single) {
    const p = a.p + delta;
    if (p < 0 || p >= a.stages[0].phases.length) {   // past either end: on to the neighboring step
      const steps = activeSteps(S.workflow).filter((s) => S.run.answer.trace.steps[s.id]);
      const next = steps[steps.findIndex((s) => s.id === a.stages[0].node) + delta];
      if (next) select({ kind: "step", id: next.id });
      return;
    }
    a.p = p;
    showPhase();
  } else {
    a.i = Math.max(0, Math.min(a.stages.length - 1, a.i + delta));
    a.p = 0;
    showStage();
  }
}

function animToggle() {
  const a = S.anim;
  if (!a) return;
  const atEnd = a.i === a.stages.length - 1 && a.p === a.stages[a.i].phases.length - 1;
  if (!a.playing && atEnd) return animRestart();
  a.playing = !a.playing;
  renderPlayer();
  schedule();
}

function animRestart() {
  const a = S.anim;
  if (!a) return;
  a.i = 0; a.p = 0; a.playing = true;
  showStage();
}

function animSpeed() {
  const speeds = [1, 1.5, 2, 0.5];
  S.anim.speed = S.speed = speeds[(speeds.indexOf(S.anim.speed) + 1) % speeds.length];
  renderPlayer();
  schedule();
}

const playerKey = (a) => [a.single, a.i, a.stages[a.i].node].join(":");
const playerPosition = (a) => (a.single ? `${a.p + 1} / ${a.stages[a.i].phases.length}` : `${a.i + 1} / ${a.stages.length}`);

function playerEl() {
  const a = S.anim;
  const stage = a.stages[a.i];
  return h("div", { class: "player", id: "player", "data-key": playerKey(a) },
    h("div", { class: "ctl" },
      h("button", { class: "nav", title: "Back", onclick: () => animStep(-1) }, "‹"),
      h("span", { class: "pos" }, playerPosition(a)),
      h("button", { class: "nav", title: "Forward", onclick: () => animStep(1) }, "›"),
      h("span", { class: "gap" }),
      h("button", { title: "Restart", onclick: animRestart }, "⟲"),
      h("button", { class: "toggle", onclick: animToggle }, a.playing ? "❚❚ pause" : "▶ play"),
      h("button", { class: "speed", title: "Speed", onclick: animSpeed }, a.speed + "×"),
      h("button", { onclick: () => stopAnim() }, "✕ close")),
    a.single
      ? h("div", { class: "jump" },   // every step is one click away, also when it is outside the view
        activeSteps(S.workflow).map((s, i) => (S.run.answer.trace.steps[s.id]
          ? h("button", { class: s.id === stage.node ? "on" : "", title: s.title, onclick: () => select({ kind: "step", id: s.id }) }, i + 1) : null)),
        h("button", { class: "all", title: "Follow the rows through every step", onclick: () => select({ kind: "answer" }) }, "▶ all steps"))
      : h("div", { class: "segs" }, a.stages.map((s, i) => h("i", { class: i < a.i ? "past" : i === a.i ? "now" : "", title: s.over + ": " + s.title,
        onclick: () => { a.i = i; a.p = 0; a.playing = true; showStage(); } }))),
    h("p", { class: "over" }, stage.over),
    h("p", { class: "title" }, stage.title),
    stage.sub ? h("p", { class: "sub" }, stage.sub) : null,
    stage.summary ? prose(stage.summary) : null,
    h("ol", null, stage.phases.map((phase, i) => h("li", { class: i < a.p ? "past" : i === a.p ? "now" : "" }, phase.text))),
    h("div", { class: "keys" }, "Space pause · ← → step · R restart · Esc close"));
}

// Within one stage only the highlighted line and the buttons change; the player itself stays.
function renderPlayer() {
  const old = $("player");
  const a = S.anim;
  if (!old || !a) return;
  if (old.dataset.key !== playerKey(a)) return old.replaceWith(playerEl());
  old.querySelector(".pos").textContent = playerPosition(a);
  old.querySelector(".toggle").textContent = a.playing ? "❚❚ pause" : "▶ play";
  old.querySelector(".speed").textContent = a.speed + "×";
  old.querySelectorAll("ol li").forEach((li, i) => { li.className = i < a.p ? "past" : i === a.p ? "now" : ""; });
}

document.addEventListener("keydown", (e) => {
  if (!S.anim || e.target.closest("input, textarea, select")) return;
  if (e.key === " ") { e.preventDefault(); animToggle(); }
  else if (e.key === "ArrowLeft") animStep(-1);
  else if (e.key === "ArrowRight") animStep(1);
  else if (e.key === "r" || e.key === "R") animRestart();
  else if (e.key === "Escape") stopAnim();
});
