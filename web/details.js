// The right panel: details of the selected node, and the data browser.

function renderDetails() {
  const panel = $("details");
  const sel = S.selected;
  let body;
  if (!sel) body = [h("p", { class: "hint" }, "Select a step to see its example data.")];
  else if (sel.kind === "dataset") body = datasetDetails();
  else if (sel.kind === "decision") body = decisionDetails(S.workflow && S.workflow.decisions.find((d) => d.id === sel.id));
  else if (sel.kind === "step") body = stepDetails(sel.id);
  else if (sel.kind === "new") body = newStepDetails(sel.after);
  else if (sel.kind === "answer") body = answerDetails();
  panel.replaceChildren(...(body || []).flat().filter(Boolean));
}

function optionCard(on, name, side, effect, why, extra, onPick) {
  return h("button", { class: "option" + (on ? " on" : ""), onclick: onPick },
    h("div", { class: "name" }, name, side ? h("small", null, side) : null),
    effect ? h("div", { class: "effect" }, "→ " + effect) : null,
    why ? h("div", { class: "why" }, why) : null, extra);
}

// ---------------------------------------------------------------- dataset

function datasetDetails() {
  const picked = S.candidates[S.pick];
  if (!picked) return [h("p", { class: "hint" }, "No dataset yet.")];
  const confirmed = picked.dataset === S.dataset;
  const out = [
    h("p", { class: "over" }, "Question"),
    h("h2", null, "Which dataset?"),
    h("p", { class: "sub" }, S.dataset
      ? "The plan uses the dataset that is selected; you can switch to another one."
      : "These datasets could answer the question. Pick the one you mean, then confirm it."),
    S.candidates.map((c, i) => optionCard(i === S.pick, c.dataset,
      c.tables.length ? "Uses " + c.tables.join(", ") : plural(c.table_count, "table"), c.answer, c.reason, null,
      () => { S.pick = i; S.preview = null; renderCanvas(); renderDetails(); })),
    confirmed ? null : h("button", { class: "primary", onclick: () => confirmDataset() }, "Confirm"),
    h("hr", { class: "rule" }),
    h("p", { class: "over" }, "Dataset"),
    h("h4", null, picked.dataset),
    h("p", { class: "sub" }, picked.reason),
  ];
  const holder = h("div");
  out.push(holder);
  tablePreview(holder, picked);
  return out;
}

// Tables of the inspected dataset, with example rows of one of them.
async function tablePreview(holder, candidate) {
  const info = await api("datasets/" + encodeURIComponent(candidate.dataset));
  const all = info.tables.map((t) => t.name);
  const shown = (S.preview && candidate.tables.includes(S.preview)) ? S.preview : candidate.tables[0] || all[0];
  const add = h("select", { onchange: () => { candidate.tables.push(add.value); S.preview = add.value; renderDetails(); } },
    h("option", { value: "" }, "+ table"), all.filter((t) => !candidate.tables.includes(t)).map((t) => h("option", { value: t }, t)));
  holder.replaceChildren(
    h("p", { class: "over" }, "Tables"),
    h("div", { class: "tablechips" },
      candidate.tables.map((t) => h("span", { class: "chip" + (t === shown ? " on" : ""), onclick: () => { S.preview = t; renderDetails(); } }, t)), add));
  if (!shown) return;
  const data = await api(`datasets/${encodeURIComponent(candidate.dataset)}/${encodeURIComponent(shown)}?limit=6`);
  holder.append(
    h("p", { class: "over section" }, "Example rows · " + shown),
    h("div", { class: "scroll" }, grid(data.columns, data.rows)),
    h("button", { class: "more", onclick: () => openData(candidate.dataset, shown) }, `${num(data.total)} rows ›`));
}

// ---------------------------------------------------------------- decision

function decisionDetails(d) {
  if (!d) return [h("p", { class: "hint" }, "This choice is no longer part of the plan.")];
  const picked = d.pick ?? d.selected;
  const settled = d.confirmed && picked === d.selected;
  return [
    h("p", { class: "over" }, "Question"),
    h("h2", null, d.question),
    h("p", { class: "sub" }, settled
      ? "The plan follows the reading that is selected; you can switch to the other one."
      : "Pick the reading you mean, then confirm it."),
    d.options.map((o, i) => optionCard(i === picked, o.label, null, o.effect, o.note, [
      o.preview ? [h("p", { class: "over" }, "With the data"), h("div", { class: "scroll" }, grid(o.preview.columns, o.preview.rows))] : null,
      h("p", { class: "over" }, "What the plan does"),
      h("ol", null, o.steps.map((s) => h("li", null, s.description))),
    ], () => { d.pick = i; renderCanvas(); renderDetails(); })),
    settled ? null : h("button", { class: "primary", onclick: () => confirmDecision(d) }, "Confirm"),
  ];
}

// ---------------------------------------------------------------- step

function stepDetails(id) {
  const steps = S.workflow ? activeSteps(S.workflow) : [];
  const index = steps.findIndex((s) => s.id === id);
  if (index < 0) return [h("p", { class: "hint" }, "This step is no longer part of the plan.")];
  const step = steps[index];
  const built = S.run && S.run.built[id];
  const running = S.run && S.run.status === "running";
  const text = h("textarea", { value: step.description, disabled: running });
  const update = h("button", { class: "primary", disabled: running, onclick: () => {
    const wanted = text.value.trim();
    if (wanted && wanted !== step.description) revise(`Change step "${step.id}" so that it does this: ${wanted}`);
  } }, "Update");
  const contract = step.contract;
  const out = [
    h("p", { class: "over" }, "Step " + (index + 1)),
    h("h2", null, step.title),
    h("div", { class: "edit" }, text, update),
    h("div", { class: "contract" },
      contract.grain ? ["One row per result: ", contract.grain, ". "] : null,
      contract.columns.length ? ["Columns: ", contract.columns.map((c) => [h("code", null, c), " "])] : null),
  ];
  if (running && S.run.step === id) out.push(h("p", { class: "sub section" }, h("span", { class: "spin", style: { display: "inline-block", marginRight: "8px" } }), S.run.text));
  if (built) {
    built.warnings.forEach((w) => out.push(h("div", { class: "warning" }, "Check this step: " + w)));
    if (S.run.status === "done") {
      out.push(S.anim ? playerEl() : h("button", { class: "more", style: { margin: "12px 0 0" }, onclick: () => startAnim(id) }, "▶ Replay the animation"));
    }
    out.push(sqlSection(step.id, built.sql));
  }
  return out;
}

function newStepDetails(after) {
  const steps = activeSteps(S.workflow);
  const index = steps.findIndex((s) => s.id === after);
  const text = h("textarea", { placeholder: "Describe what the step should do…" });
  const where = index >= 0 ? `right after step ${index + 1} ("${after}")` : "where it belongs";
  return [
    h("p", { class: "over" }, "New step"),
    h("h2", null, index >= 0 ? `Add a step after step ${index + 1}` : "Add a step"),
    h("div", { class: "edit" }, text, h("button", { class: "primary", onclick: () => {
      if (text.value.trim()) revise(`Add a new step ${where} that does this: ${text.value.trim()}`);
    } }, "Add")),
  ];
}

function sqlSection(name, sql) {
  const block = codeBlock(name, sql);
  block.hidden = !S.showSql;
  return h("div", null,
    h("button", { class: "sqltoggle", onclick: () => { S.showSql = !S.showSql; block.hidden = !S.showSql; } }, "SQL"), block);
}

// ---------------------------------------------------------------- answer

function answerDetails() {
  const answer = S.run && S.run.answer;
  if (!answer) return [h("p", { class: "over" }, "Answer"), h("h2", null, S.question), h("p", { class: "sub" }, "Run the plan to get the answer.")];
  return [
    h("p", { class: "over" }, "Answer"),
    h("h2", null, S.question),
    S.anim ? playerEl() : h("button", { class: "more", style: { margin: "0 0 10px" }, onclick: () => startAnim() }, "▶ Replay the animation"),
    prose(answer.summary),
    h("p", { class: "over section" }, "Result" + (answer.total > answer.rows.length ? ` · first ${answer.rows.length} of ${num(answer.total)} rows` : "")),
    h("div", { class: "scroll" }, grid(answer.columns, answer.rows)),
    sqlSection("Final query", answer.sql),
  ];
}

// ---------------------------------------------------------------- data browser

function openData(dataset, table) {
  S.data = { dataset, table: table || null };
  setTab("data");
}

function setTab(tab) {
  S.tab = tab;
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  $("details").hidden = tab !== "details";
  $("data").hidden = tab !== "data";
  if (tab === "data") renderData();
}

async function renderData() {
  const panel = $("data");
  const { dataset, table } = S.data;
  if (!dataset) {
    const list = h("div", { class: "list" });
    const fill = (query) => list.replaceChildren(...S.datasets
      .filter((d) => d.name.toLowerCase().includes(query.toLowerCase()))
      .map((d) => h("button", { onclick: () => openData(d.name) }, d.name, h("small", null, `${plural(d.tables, "table")} · ${bytes(d.bytes)}`))));
    const search = h("input", { class: "search", placeholder: "Search datasets", oninput: () => fill(search.value) });
    fill("");
    panel.replaceChildren(h("p", { class: "over" }, `Datasets  ${S.datasets.length}`), search, list);
    return;
  }
  const info = await api("datasets/" + encodeURIComponent(dataset));
  if (!table) {
    panel.replaceChildren(
      h("button", { class: "crumb", onclick: () => openData(null) }, "‹ All datasets"),
      h("h2", null, dataset),
      h("p", { class: "over section" }, `Tables  ${info.tables.length}`),
      h("div", { class: "list" }, info.tables.map((t) => h("button", { onclick: () => openData(dataset, t.name) },
        t.name, h("small", null, plural(t.columns.length, "column"))))));
    return;
  }
  const data = await api(`datasets/${encodeURIComponent(dataset)}/${encodeURIComponent(table)}?limit=100`);
  panel.replaceChildren(
    h("button", { class: "crumb", onclick: () => openData(dataset) }, "‹ " + dataset),
    h("h2", null, table),
    h("p", { class: "sub" }, `${num(data.total)} rows` + (data.total > data.rows.length ? `, the first ${data.rows.length} shown` : "")),
    h("div", { class: "scroll" }, grid(data.columns, data.rows)));
}
