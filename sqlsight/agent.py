"""The agent: retrieve datasets, draft the workflow, and build it step by step."""
import hashlib
import json
import re
import sqlite3

from . import db, llm, trace

OPERATIONS = ["select", "filter", "join", "aggregate", "derive", "window", "sort", "limit", "union"]
MAX_REPAIRS = 2

PLAN_FORMAT = """{
  "steps": [
    {
      "id": "<snake_case name, used as the name of this step's result>",
      "op": "<one of: select, filter, join, aggregate, derive, window, sort, limit, union>",
      "inputs": ["<base tables and earlier step ids this step reads>"],
      "title": "<what the step does, at most nine plain words, starting with a verb>",
      "description": "<one sentence a person who does not know SQL can check>",
      "purpose": "<a few words on why the answer needs this step>",
      "contract": {
        "grain": "<what one output row stands for>",
        "key": ["<columns that identify an output row>"],
        "columns": ["<output columns>"]
      }
    }
  ],
  "decisions": [
    {
      "question": "<the choice, as a short question>",
      "main": {
        "label": "<the reading the steps above follow, a few words>",
        "effect": "<what the answer looks like under this reading>",
        "note": "<when this reading is the right one>",
        "preview_sql": "<SELECT>"
      },
      "alt": {
        "label": "<the other reading>",
        "effect": "<...>",
        "note": "<...>",
        "preview_sql": "<SELECT>",
        "steps": [<the steps this reading rewrites, complete, each reusing the id of the step it replaces>]
      }
    }
  ]
}"""

PLAN_RULES = """Rules for the plan:
- Use three to eight steps. Each step performs one operation on the data, so that a reader can follow the data from the source tables to the answer. The last step returns the answer.
- A step reads base tables or the results of earlier steps. Step ids must differ from all table names.
- Keep in every step the columns that later steps need, including a readable name for each entity in the answer.
- Add a decision only where the question can honestly be read in two ways that lead to different answers, for example which column stands for an entity or at which granularity a measure is aggregated. Most questions need none; never raise more than two.
- The steps follow the "main" reading of every decision. The "alt" reading lists every step whose description or contract changes under it, rewritten in full and with the same id.
- Each preview_sql is one short SQLite SELECT over the base tables that shows what the reading produces at the step it changes: a readable label, the measure, at most four columns, the most telling rows first, LIMIT 4."""


def _slug(text, fallback):
    slug = re.sub(r"[^a-z0-9]+", "_", str(text or "").lower()).strip("_")
    if not slug or not slug[0].isalpha():
        slug = fallback
    return slug[:40]


def _strings(value):
    if isinstance(value, str):
        value = [value]
    return [str(v).strip() for v in (value or []) if str(v).strip()]


def _clean_step(raw, sid, known, table_names):
    lookup = {t.lower(): t for t in table_names}
    inputs = []
    for name in _strings(raw.get("inputs")):
        target = known.get(name) or known.get(_slug(name, "")) or lookup.get(name.lower())
        if target and target != sid and target not in inputs:
            inputs.append(target)
    contract = raw.get("contract") if isinstance(raw.get("contract"), dict) else {}
    op = str(raw.get("op") or "select").lower()
    description = str(raw.get("description") or raw.get("title") or "").strip()
    return {
        "id": sid,
        "op": op if op in OPERATIONS else "select",
        "inputs": inputs,
        "title": str(raw.get("title") or description).strip(),
        "description": description,
        "purpose": str(raw.get("purpose") or "").strip(),
        "contract": {
            "grain": str(contract.get("grain") or "").strip(),
            "key": _strings(contract.get("key")),
            "columns": _strings(contract.get("columns")),
        },
    }


def normalize(raw, dataset):
    """Turn the model's plan into a well-formed workflow."""
    table_names = db.table_names(dataset)
    taken = {t.lower() for t in table_names}
    steps, known = [], {}
    for i, item in enumerate(raw.get("steps") or []):
        if not isinstance(item, dict):
            continue
        sid = base = _slug(item.get("id"), f"step_{i + 1}")
        n = 2
        while sid in taken:
            sid, n = f"{base}_{n}", n + 1
        taken.add(sid)
        step = _clean_step(item, sid, known, table_names)
        if not step["inputs"] and steps:
            step["inputs"] = [steps[-1]["id"]]
        known[str(item.get("id"))] = sid
        known[sid] = sid
        steps.append(step)
    if not steps:
        raise llm.ModelError("The model returned a plan without steps.")

    order = {s["id"]: i for i, s in enumerate(steps)}
    decisions, claimed = [], set()
    for item in (raw.get("decisions") or []):
        if len(decisions) == 2 or not isinstance(item, dict):
            break
        main, alt = item.get("main") or {}, item.get("alt") or {}
        rewrites = {}
        for s in alt.get("steps") or []:
            sid = known.get(str(s.get("id"))) if isinstance(s, dict) else None
            if sid:
                earlier = {k: v for k, v in known.items() if order[v] < order[sid]}
                rewrites[sid] = _clean_step(s, sid, earlier, table_names)
        if not rewrites or claimed & set(rewrites):
            continue
        claimed |= set(rewrites)
        ids = sorted(rewrites, key=order.get)

        def option(side, option_steps):
            return {
                "label": str(side.get("label") or "").strip(),
                "effect": str(side.get("effect") or "").strip(),
                "note": str(side.get("note") or "").strip(),
                "preview_sql": str(side.get("preview_sql") or "").strip().rstrip(";"),
                "steps": option_steps,
            }

        decisions.append({
            "id": f"d{len(decisions) + 1}",
            "at": ids[0],
            "question": str(item.get("question") or "Which reading?").strip(),
            "options": [option(main, [steps[order[i]] for i in ids]), option(alt, [rewrites[i] for i in ids])],
            "selected": 0,
            "confirmed": False,
        })
    decisions.sort(key=lambda d: order[d["at"]])
    for n, d in enumerate(decisions):
        d["id"] = f"d{n + 1}"
    return {"steps": steps, "decisions": decisions}


def active_steps(workflow):
    """The steps as they run: each decision's selected reading replaces the steps it rewrites."""
    chosen = {}
    for d in workflow.get("decisions") or []:
        for s in d["options"][d.get("selected", 0)]["steps"]:
            chosen[s["id"]] = s
    return [chosen.get(s["id"], s) for s in workflow["steps"]]


# ---------------------------------------------------------------- retrieval

def retrieve(question):
    names = list(db.dataset_paths())
    if not names:
        raise llm.ModelError(f"No datasets found in {db.DATA_DIR}.")
    prompt = f"""You help an analyst find the dataset that can answer a question.

Question: {question}

Datasets, each with its tables and their columns:

{db.catalog_text()}

Pick up to three datasets that could answer the question, the most likely first. Include a dataset only if the question could reasonably be about it.

Return JSON only:
{{"candidates": [{{"dataset": "<name>", "tables": ["<tables the answer would read>"], "answer": "Answer would <how it is computed from this dataset, one short sentence>", "reason": "<one short sentence: why this dataset fits, and any caveat>"}}]}}"""
    reply = llm.complete_json(prompt)
    lookup = {n.lower(): n for n in names}
    out = []
    for c in reply.get("candidates") or []:
        name = lookup.get(str(c.get("dataset", "")).lower())
        if not name or any(o["dataset"] == name for o in out):
            continue
        tables = [t["name"] for t in (db.find_table(name, x) for x in _strings(c.get("tables"))) if t]
        out.append({
            "dataset": name,
            "tables": tables,
            "answer": str(c.get("answer") or "").strip(),
            "reason": str(c.get("reason") or "").strip(),
            "table_count": len(db.tables(name)),
        })
    if not out:
        raise llm.ModelError("No dataset seems to answer this question.")
    return out[:3]


# ---------------------------------------------------------------- drafting

def draft(question, dataset, tables=None):
    prompt = f"""You plan how to answer a data question over a SQLite database. The plan is a workflow of steps that an analyst reviews and edits before any SQL is written.

Question: {question}

Schema:
{db.schema_text(dataset, tables)}

{PLAN_RULES}

Return JSON only, in this format:
{PLAN_FORMAT}"""
    workflow = normalize(llm.complete_json(prompt), dataset)
    add_previews(dataset, workflow)
    return workflow


def revise(question, dataset, tables, workflow, instruction):
    steps = active_steps(workflow)
    decisions = []
    for d in workflow.get("decisions") or []:
        main, alt = d["options"][d["selected"]], d["options"][1 - d["selected"]]
        side = lambda o: {k: o[k] for k in ("label", "effect", "note", "preview_sql")}
        decisions.append({"question": d["question"], "main": side(main), "alt": {**side(alt), "steps": alt["steps"]}})
    plan = json.dumps({"steps": steps, "decisions": decisions}, indent=1)
    prompt = f"""You maintain the plan for answering a data question over a SQLite database. Apply the change the analyst asks for and return the whole updated plan.

Question: {question}

Schema:
{db.schema_text(dataset, tables)}

Current plan:
{plan}

Change requested: {instruction}

{PLAN_RULES}
- Copy every step that the change does not affect exactly as it is. Rewrite the title, description and contract of each step that it does affect, including later steps that depend on it.
- Keep a decision while it still applies, with its rewritten steps brought up to date, and drop it otherwise. Do not add a decision unless the change introduces one.

Return JSON only, in this format:
{PLAN_FORMAT}"""
    updated = normalize(llm.complete_json(prompt), dataset)
    before = {d["question"]: d for d in workflow.get("decisions") or []}
    for d in updated["decisions"]:
        old = before.get(d["question"])
        if old:
            d["confirmed"] = old.get("confirmed", False)
            for new_option, old_option in zip(d["options"], (old["options"][old["selected"]], old["options"][1 - old["selected"]])):
                if new_option["preview_sql"] == old_option.get("preview_sql") and old_option.get("preview"):
                    new_option["preview"] = old_option["preview"]
    add_previews(dataset, updated)
    return updated


def add_previews(dataset, workflow):
    """Run the short query of every reading so that the choice can be made on rows."""
    pending = [o for d in workflow["decisions"] for o in d["options"] if "preview" not in o]
    if not pending:
        return
    conn = db.connect(dataset)
    try:
        for option in pending:
            option["preview"] = _preview(conn, dataset, option)
    finally:
        conn.close()


def _preview(conn, dataset, option):
    sql = option["preview_sql"]
    for attempt in range(2):
        try:
            if not re.match(r"\s*(select|with)\b", sql, re.I):
                raise sqlite3.Error("not a SELECT statement")
            columns, rows = db.run(conn, sql, limit=4, seconds=20)
            option["preview_sql"] = sql
            return {"columns": columns, "rows": rows}
        except sqlite3.Error as err:
            if attempt:
                return None
            sql = llm.complete_sql(f"""This SQLite query should preview the reading "{option['label']}" ({option['effect']}) but it fails.

Schema:
{db.schema_text(dataset)}

Query:
{sql}

Error: {err}

Return the corrected query in a ```sql block. Keep it short, at most four columns, LIMIT 4.""")
    return None


# ---------------------------------------------------------------- building

class StepFailed(Exception):
    pass


def _signature(dataset, step, parents):
    body = json.dumps([dataset, step["op"], step["inputs"], step["description"], step["contract"], parents], sort_keys=True)
    return hashlib.sha1(body.encode()).hexdigest()[:16]


def _materialize(conn, step, sql):
    if not re.match(r"\s*(select|with)\b", sql, re.I):
        raise sqlite3.Error("the step must be a single SELECT statement")
    name = db.quote(step["id"])
    conn.execute(f"DROP TABLE IF EXISTS temp.{name}")
    db.run(conn, f"CREATE TEMP TABLE {name} AS {sql}", seconds=60)
    info = conn.execute(f"PRAGMA temp.table_info({name})").fetchall()
    columns = [c[1] for c in info]
    count = conn.execute(f"SELECT COUNT(*) FROM temp.{name}").fetchone()[0]
    _, sample = db.run(conn, f"SELECT * FROM temp.{name} LIMIT 3")
    return {"id": step["id"], "sql": sql, "columns": columns, "types": [c[2] or "" for c in info],
            "count": count, "sample": sample}


def _violations(conn, dataset, step, built, earlier):
    """Check the result of a step against its contract."""
    problems = []
    have = {c.lower() for c in built["columns"]}
    if len(have) < len(built["columns"]) or any(re.search(r":\d+$", c) for c in built["columns"]):
        problems.append("two output columns share a name; give every column a distinct name")
    missing = [c for c in step["contract"]["columns"] if c.lower() not in have]
    if missing:
        problems.append("the output lacks the expected column(s) " + ", ".join(missing))
    if built["count"] == 0:
        problems.append("the result is empty; check filters and join conditions against the sample values")
    key = step["contract"]["key"]
    if key and built["count"] and all(k.lower() in have for k in key):
        cols = ", ".join(db.quote(k) for k in key)
        dup = conn.execute(
            f"SELECT 1 FROM temp.{db.quote(step['id'])} GROUP BY {cols} HAVING COUNT(*) > 1 LIMIT 1").fetchone()
        if dup:
            problems.append(f"the key ({', '.join(key)}) is not unique in the result, so rows are duplicated")
    if step["op"] == "join":
        sizes = []
        for name in step["inputs"]:
            if name in earlier:
                sizes.append(earlier[name]["count"])
            else:
                sizes.append(db.row_count(dataset, name) or 0)
        if sizes and built["count"] > max(sizes):
            problems.append(f"the join returns {built['count']:,} rows, more than its largest input ({max(sizes):,}); "
                            "it multiplies rows, so check the join keys")
    return problems


def _step_prompt(question, schema, steps, index, earlier):
    step = steps[index]
    outline = "\n".join(
        f"{i + 1}. {s['id']}: {s['description']}" + ("   <- this step" if i == index else "")
        for i, s in enumerate(steps))
    available = []
    for s in steps[:index]:
        b = earlier[s["id"]]
        cols = ", ".join(f"{c} {t}".strip() for c, t in zip(b["columns"], b["types"]))
        rows = "; ".join("(" + ", ".join(repr(v) for v in row) + ")" for row in b["sample"])
        available.append(f"{s['id']}({cols})  -- {b['count']:,} rows, e.g. {rows}")
    contract = step["contract"]
    return f"""You implement one step of a plan that answers a data question over a SQLite database. Every step becomes one common table expression named after its id, and later steps read it like a table.

Question: {question}

Schema:
{schema}

Plan:
{outline}

Results of the earlier steps, which you can read as tables:
{chr(10).join(available) or "(none)"}

The step to implement:
id: {step['id']}
operation: {step['op']}
reads: {', '.join(step['inputs']) or '(decide from the description)'}
does: {step['description']}
one output row is: {contract['grain'] or '(not stated)'}
key: {', '.join(contract['key']) or '(not stated)'}
output columns: {', '.join(contract['columns']) or '(not stated)'}"""


def _generate(question, schema, steps, index, earlier):
    return llm.complete_sql(_step_prompt(question, schema, steps, index, earlier) + """

Write the body of this common table expression: one SQLite SELECT statement that does exactly what the step says, and nothing that belongs to a later step. Name the output columns as listed and keep any other column that a later step needs.

Return only the SQL in a ```sql block.""")


def _repair(question, schema, steps, index, earlier, sql, problems):
    return llm.complete_sql(_step_prompt(question, schema, steps, index, earlier) + f"""

The current SQL of this step:
{sql}

It has to be corrected because:
{chr(10).join('- ' + p for p in problems)}

Return only the corrected SQL in a ```sql block.""")


def final_query(steps, built):
    parts = []
    for s in steps:
        body = "\n".join("  " + line for line in built[s["id"]]["sql"].strip().splitlines())
        parts.append(f"{s['id']} AS (\n{body}\n)")
    return "WITH " + ",\n".join(parts) + f"\nSELECT * FROM {steps[-1]['id']}"


def summarize(question, columns, rows, total):
    table = "\n".join(" | ".join("" if v is None else str(v) for v in row) for row in rows[:25])
    return llm.complete(f"""Question: {question}

Result of the query ({total:,} rows{', the first 25 shown' if total > 25 else ''}):
{' | '.join(columns)}
{table}

Write the answer for the person who asked. First one sentence that states the answer, with the key name or value in **bold**. Then, only if the result lists several items, a list of up to ten lines that start with "- " and give each item with its value. Use thousands separators. Report what the result shows as it is; do not mention SQL, tables or columns, and add no caveats or remarks about the question.""")


def run(question, dataset, steps, cache=None):
    """Build the workflow step by step. Yields progress events and, at the end, the answer."""
    cache = cache or {}
    focus = sorted({name for s in steps for name in s["inputs"] if db.find_table(dataset, name)})
    conn = db.connect(dataset)
    try:
        schema = db.schema_text(dataset, focus)
        built, signatures = {}, {}
        for index, step in enumerate(steps):
            number = index + 1
            signature = _signature(dataset, step, [signatures.get(i, i) for i in step["inputs"]])
            signatures[step["id"]] = signature
            kept = cache.get(step["id"]) or {}
            reuse = kept.get("signature") == signature and kept.get("sql")
            yield {"type": "status", "step": step["id"], "text": f"Building step {number}"}
            sql = kept["sql"] if reuse else _generate(question, schema, steps, index, built)
            repairs, result, problems = 0, None, []
            while True:
                try:
                    result = _materialize(conn, step, sql)
                    problems = [] if reuse else _violations(conn, dataset, step, result, built)
                except sqlite3.Error as err:
                    result, problems = None, [f"SQLite error: {err}"]
                if not problems or repairs == MAX_REPAIRS:
                    break
                repairs += 1
                reuse = False
                yield {"type": "status", "step": step["id"], "text": f"Checking step {number}", "detail": problems[0]}
                sql = _repair(question, schema, steps, index, built, sql, problems)
            if result is None:
                raise StepFailed(f"Step {number} could not be built. {problems[0]}")
            result["signature"] = signature
            result["warnings"] = problems
            built[step["id"]] = result
            yield {"type": "step", "step": step["id"], "sql": sql, "signature": signature,
                   "columns": result["columns"], "count": result["count"], "warnings": problems}

        frames = {}
        for event in trace.trace(conn, dataset, steps, built, frames):
            yield event
        last = steps[-1]["id"]
        columns, rows = db.run(conn, f"SELECT * FROM temp.{db.quote(last)}", limit=200)
        total = built[last]["count"]
        yield {"type": "status", "step": None, "text": "Writing the answer"}
        try:
            summary = summarize(question, columns, rows, total)
        except llm.ModelError:
            summary = f"The query returned {total:,} rows."
        yield {"type": "answer", "columns": columns, "rows": rows, "total": total, "summary": summary,
               "sql": final_query(steps, built), "trace": frames}
    finally:
        conn.close()
