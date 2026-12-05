"""Row tracing for the data transformation animation.

Starting from two rows of the answer, the workflow is walked backward. Between a step and each
of its inputs, rows are linked on the columns they share, so the same rows can be followed
from the source tables to the answer. Every row shown comes from the database.
"""
import re
import sqlite3

from . import db

ANSWER_ROWS = 2   # rows of the answer that are traced
GROUP_ROWS = 2    # input rows kept per output row of an aggregation
STEP_ROWS = 6     # traced rows kept per step
MAX_COLUMNS = 6


def _is_real(type_name):
    return any(t in (type_name or "").upper() for t in ("REAL", "FLOA", "DOUB"))


def _pick(columns, prefer, limit=MAX_COLUMNS):
    """Choose the columns to display: preferred ones first, then the rest, in table order."""
    wanted = {c.lower() for c in prefer}
    chosen = [c for c in columns if c.lower() in wanted][:limit]
    for c in columns:
        if len(chosen) >= limit:
            break
        if c not in chosen:
            chosen.append(c)
    return [c for c in columns if c in chosen]


def _mentioned(columns, sql):
    """Columns that the SQL of a step refers to by name."""
    return [c for c in columns if re.search(r"(?<![\w])" + re.escape(c) + r"(?![\w])", sql, re.I)]


class _Relation:
    """A base table or the result of a step, read with its row ids."""

    def __init__(self, conn, dataset, name, built):
        self.conn, self.name = conn, name
        self.is_step = name in built
        if self.is_step:
            self.columns, self.types = built[name]["columns"], built[name]["types"]
            self.count = built[name]["count"]
            self.source = f"temp.{db.quote(name)}"
            self.rowid = "rowid"
        else:
            table = db.find_table(dataset, name)
            self.columns = [c["name"] for c in table["columns"]]
            self.types = [c["type"] for c in table["columns"]]
            self.count = db.row_count(dataset, table["name"])
            self.source = f"main.{db.quote(table['name'])}"
            try:
                conn.execute(f"SELECT rowid FROM {self.source} LIMIT 1")
                self.rowid = "rowid"
            except sqlite3.Error:
                self.rowid = "NULL"

    def select(self, where="", params=(), limit=None):
        sql = f"SELECT {self.rowid}, * FROM {self.source} {where}"
        try:
            _, rows = db.run(self.conn, sql, params, limit=limit, seconds=10)
        except sqlite3.Error:
            return []
        return [(r[0] if r[0] is not None else tuple(r[1:]), r[1:]) for r in rows]

    def by_ids(self, ids):
        ids = [i for i in ids if isinstance(i, int)]
        if not ids:
            return {}
        marks = ", ".join("?" * len(ids))
        found = dict(self.select(f"WHERE rowid IN ({marks})", ids))
        return {i: found[i] for i in ids if i in found}

    def cells(self, row, columns):
        index = {c: i for i, c in enumerate(self.columns)}
        return [row[index[c]] if c in index else None for c in columns]


def _link_sets(step, shared, out_types, grouped):
    """Candidate sets of shared columns to link on, the most specific first."""
    key = {k.lower() for k in step["contract"]["key"]}
    keyed = [p for p in shared if p[0].lower() in key]
    ids = [p for p in shared if p[0].lower() in key
           or re.search(r"(id|code|key|name|no|num)$", p[0].lower())]
    plain = [p for p in shared if not _is_real(out_types.get(p[0], ""))]
    order = [keyed, ids, plain] if grouped else [shared, keyed, ids, plain]
    best = (keyed or ids or plain or shared)[:1]
    sets = []
    for candidate in order + [best]:
        if candidate and candidate not in sets:
            sets.append(candidate)
    return sets


def _link(out_rows, out_rel, in_rel, step, grouped):
    """Link traced output rows to rows of one input. Returns (link columns, {out id: [(in id, row)]})."""
    lookup = {c.lower(): c for c in in_rel.columns}
    shared = [(c, lookup[c.lower()]) for c in out_rel.columns if c.lower() in lookup]
    if not shared:
        return [], {}
    out_types = dict(zip(out_rel.columns, out_rel.types))
    position = {c: i for i, c in enumerate(out_rel.columns)}
    per_row = GROUP_ROWS if grouped else 1
    for pairs in _link_sets(step, shared, out_types, grouped):
        where = "WHERE " + " AND ".join(f"{db.quote(i)} IS ?" for _, i in pairs)
        links = {}
        for out_id, row in out_rows.items():
            found = in_rel.select(where, [row[position[o]] for o, _ in pairs], limit=per_row)
            if found:
                links[out_id] = found
        if links:
            return pairs, links
    return [], {}


def _dropped(out_rel, in_rel, pairs):
    """One row of the input that the step removes."""
    if not pairs or in_rel.count is None or in_rel.count <= out_rel.count:
        return None
    ins = ", ".join(db.quote(i) for _, i in pairs)
    outs = ", ".join(db.quote(o) for o, _ in pairs)
    found = in_rel.select(f"WHERE ({ins}) NOT IN (SELECT {outs} FROM {out_rel.source})", limit=1)
    return found[0] if found else None


def _plural(n, word):
    return f"{n} example {word}" + ("" if n == 1 else "s")


def trace(conn, dataset, steps, built, out):
    """Fill `out` with the frames of the animation. Yields progress events."""
    relations = {}

    def relation(name):
        if name not in relations:
            relations[name] = _Relation(conn, dataset, name, built)
        return relations[name]

    colors = iter(range(1000))
    traced = {s["id"]: {} for s in steps}      # step id -> {row id: color}
    sources = {}                               # table -> {"rows": {row id: (color, row)}, "prefer": set}
    last = relation(steps[-1]["id"])
    for row_id, _ in last.select(limit=ANSWER_ROWS):
        traced[steps[-1]["id"]][row_id] = next(colors)

    frames = {}
    for number in range(len(steps), 0, -1):
        step = steps[number - 1]
        yield {"type": "status", "step": step["id"], "text": f"Tracing example rows through step {number}"}
        rel = relation(step["id"])
        marks = traced[step["id"]]
        if not marks:                          # not linked from the answer: show its first rows
            for row_id, _ in rel.select(limit=ANSWER_ROWS):
                marks[row_id] = next(colors)
        out_rows = rel.by_ids(sorted(marks, key=marks.get))
        inputs = [relation(n) for n in step["inputs"] if n in built or db.find_table(dataset, n)]
        grouped = step["op"] == "aggregate" or bool(
            re.search(r"\bgroup\s+by\b", built[step["id"]]["sql"], re.I)
            and inputs and inputs[0].count and rel.count < inputs[0].count)

        linked = {}
        for in_rel in inputs:
            pairs, links = _link(out_rows, rel, in_rel, step, grouped)
            linked[in_rel.name] = (pairs, links)
        # the main input is the one that shares the most with the output; steps before tables
        main = max(inputs, key=lambda r: (len(linked[r.name][1]) > 0, len(linked[r.name][0]), r.is_step),
                   default=None)
        pairs, links = linked[main.name] if main else ([], {})

        dropped = None
        if main and links and not grouped:
            dropped = _dropped(rel, main, pairs)

        # hand the linked rows to the inputs, so that earlier frames follow the same rows
        for in_rel in inputs:
            in_pairs, in_links = linked[in_rel.name]
            carried = [(row_id, row, marks[out_id]) for out_id, found in in_links.items() for row_id, row in found]
            if in_rel is main and dropped:
                carried.append((dropped[0], dropped[1], next(colors)))
                dropped = (*dropped, carried[-1][2])
            for row_id, row, color in carried:
                if in_rel.is_step:
                    if row_id in traced[in_rel.name] or len(traced[in_rel.name]) < STEP_ROWS:
                        traced[in_rel.name].setdefault(row_id, color)
                else:
                    table = sources.setdefault(in_rel.name, {"rows": {}, "prefer": set()})
                    table["rows"].setdefault(row_id, (color, row))
                    table["prefer"] |= {i.lower() for _, i in in_pairs} | {c.lower() for c in rel.columns}
                    table["prefer"] |= {c.lower() for c in _mentioned(in_rel.columns, built[step["id"]]["sql"])}
            if not in_rel.is_step:
                sources.setdefault(in_rel.name, {"rows": {}, "prefer": set()})

        in_names = {c.lower() for c in main.columns} if main else set()
        new = [c for c in rel.columns if c.lower() not in in_names] if main else []
        link_out = [o for o, _ in pairs]
        out_columns = _pick(rel.columns, link_out + new)
        frame = {
            "from": main.name if main else None,
            "in_total": main.count if main else None,
            "out_total": rel.count,
            "link": link_out,
            "new": [c for c in new if c in out_columns],
            "columns": out_columns,
            "hidden": len(rel.columns) - len(out_columns),
        }

        if not main or not links:
            frame["mode"] = "side"
            before = main.select(limit=ANSWER_ROWS) if main else []
            in_columns = _pick(main.columns, []) if main else []
            frame["input"] = {"columns": in_columns, "rows": [{"c": -1, "v": main.cells(r, in_columns)} for _, r in before]}
            frame["rows"] = [{"c": marks[i], "v": rel.cells(r, out_columns)} for i, r in out_rows.items()]
            frame["new"] = []
            frame["phases"] = ([{"do": "show", "text": f"{_plural(len(before), 'row')} from {main.name}"}] if before else []) + [
                {"do": "swap", "text": "the step returns rows in a new shape"}]
        elif grouped:
            frame["mode"] = "group"
            used = _mentioned(main.columns, built[step["id"]]["sql"])
            in_columns = _pick(main.columns, [i for _, i in pairs] + used, limit=4)
            order = list(out_rows)
            frame["input"] = {"columns": in_columns, "rows": [
                {"c": marks[out_id], "to": order.index(out_id), "v": main.cells(row, in_columns)}
                for out_id in order for _, row in links.get(out_id, [])]}
            frame["rows"] = [{"c": marks[i], "v": rel.cells(r, out_columns)} for i, r in out_rows.items()]
            made = ", ".join(frame["new"][:3]) or "the totals"
            frame["phases"] = [
                {"do": "group", "text": "rows are grouped by " + (", ".join(link_out) or "their key")},
                {"do": "merge", "text": f"each group collapses into one row with {made}"}]
        else:
            frame["mode"] = "row"
            sources_of = {}
            for out_id, found in links.items():
                sources_of.setdefault(found[0][0], []).append(out_id)
            rows = []
            for out_id, row in out_rows.items():
                repeated = out_id in links and len(sources_of[links[out_id][0][0]]) > 1
                rows.append({"c": marks[out_id], "status": "expanded" if repeated else "kept",
                             "v": rel.cells(row, out_columns)})
            if dropped:
                by_lower = {c.lower(): c for c in main.columns}
                values = [main.cells(dropped[1], [by_lower[c.lower()]])[0] if c.lower() in by_lower else None
                          for c in out_columns]
                rows.append({"c": dropped[2], "status": "dropped", "v": values})
            frame["rows"] = rows
            gone = len([c for c in main.columns if c.lower() not in {x.lower() for x in rel.columns}])
            phases = [{"do": "show", "text": f"{_plural(len(rows), 'row')} from {main.name}"}]
            if dropped:
                phases.append({"do": "mark", "text": "1 of them doesn't qualify"})
                phases.append({"do": "drop", "text": "it drops out"})
            if any(r["status"] == "expanded" for r in rows):
                phases.append({"do": "mark", "text": "a row that matches several rows is repeated"})
            if frame["new"]:
                phases.append({"do": "fill", "text": "add " + ", ".join(frame["new"][:3])})
            elif gone and not dropped:
                phases.append({"do": "trim", "text": f"{gone} column{'s are' if gone != 1 else ' is'} not needed"})
            if len(phases) == 1:
                phases.append({"do": "trim", "text": "the rows are put in order" if step["op"] == "sort" else "the rows pass through"})
            frame["phases"] = phases
        frames[step["id"]] = frame

    tables = []
    first_use = {}
    for index, step in enumerate(steps):
        for name in step["inputs"]:
            first_use.setdefault(name, index)
    for name, table in sorted(sources.items(), key=lambda item: first_use.get(item[0], 0)):
        rel = relation(name)
        rows = sorted(table["rows"].values(), key=lambda item: item[0])
        columns = _pick(rel.columns, table["prefer"])
        if not rows:
            rows = [(-1, r) for _, r in rel.select(limit=ANSWER_ROWS)]
        tables.append({"table": name, "columns": columns, "total": rel.count,
                       "rows": [{"c": color, "v": rel.cells(row, columns)} for color, row in rows]})
    out["steps"] = frames
    out["sources"] = tables
