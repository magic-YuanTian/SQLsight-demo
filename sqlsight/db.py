"""Read-only access to the SQLite datasets."""
import functools
import os
import sqlite3
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("SQLSIGHT_DATA", ROOT / "databases"))
EXTENSIONS = {".sqlite", ".sqlite3", ".db"}


def quote(name):
    return '"' + str(name).replace('"', '""') + '"'


def dataset_paths():
    if not DATA_DIR.is_dir():
        return {}
    files = [p for p in DATA_DIR.iterdir() if p.suffix.lower() in EXTENSIONS and p.is_file()]
    return {p.stem: p for p in sorted(files, key=lambda p: p.stem.lower())}


def path_of(dataset):
    paths = dataset_paths()
    if dataset not in paths:
        raise KeyError(f"Unknown dataset: {dataset}")
    return paths[dataset]


def connect(dataset):
    uri = path_of(dataset).resolve().as_uri() + "?mode=ro"
    return sqlite3.connect(uri, uri=True, check_same_thread=False)


def clean(value):
    if isinstance(value, bytes):
        return f"<{len(value)} bytes>"
    if isinstance(value, float) and value != value:
        return None
    return value


def run(conn, sql, params=(), limit=None, seconds=30):
    """Execute one statement and return (columns, rows), giving up after `seconds`."""
    deadline = time.monotonic() + seconds
    conn.set_progress_handler(lambda: time.monotonic() > deadline, 20000)
    try:
        cur = conn.execute(sql, params)
        columns = [d[0] for d in cur.description] if cur.description else []
        rows = cur.fetchmany(limit) if limit else cur.fetchall()
        return columns, [[clean(v) for v in row] for row in rows]
    except sqlite3.OperationalError as err:
        if "interrupt" in str(err).lower():
            raise sqlite3.OperationalError(f"the query took longer than {seconds} seconds") from None
        raise
    finally:
        conn.set_progress_handler(None, 0)


@functools.lru_cache(maxsize=None)
def _tables(path, mtime):
    conn = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True)
    try:
        names = [r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') "
            "AND name NOT LIKE 'sqlite_%' ORDER BY rowid")]
        tables = []
        for name in names:
            try:
                info = conn.execute(f"PRAGMA table_info({quote(name)})").fetchall()
            except sqlite3.Error:
                continue    # a view that no longer matches its tables
            tables.append({"name": name, "columns": [{"name": c[1], "type": (c[2] or "").upper()} for c in info]})
        return tables
    finally:
        conn.close()


def tables(dataset):
    path = path_of(dataset).resolve()
    return _tables(str(path), path.stat().st_mtime)


def table_names(dataset):
    return [t["name"] for t in tables(dataset)]


def find_table(dataset, name):
    for t in tables(dataset):
        if t["name"].lower() == str(name).lower():
            return t
    return None


@functools.lru_cache(maxsize=None)
def _count(path, mtime, table):
    conn = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True)
    try:
        return run(conn, f"SELECT COUNT(*) FROM {quote(table)}", seconds=10)[1][0][0]
    except sqlite3.Error:
        return None
    finally:
        conn.close()


def row_count(dataset, table):
    path = path_of(dataset).resolve()
    return _count(str(path), path.stat().st_mtime, table)


def list_datasets():
    out = []
    for name, path in dataset_paths().items():
        try:
            n = len(tables(name))
        except sqlite3.Error:
            continue
        out.append({"name": name, "tables": n, "bytes": path.stat().st_size})
    return out


def table_rows(dataset, table, limit=50, offset=0):
    t = find_table(dataset, table)
    if t is None:
        raise KeyError(f"Unknown table: {table}")
    conn = connect(dataset)
    try:
        columns, rows = run(conn, f"SELECT * FROM {quote(t['name'])} LIMIT ? OFFSET ?", (limit, offset))
    finally:
        conn.close()
    return {"table": t["name"], "columns": columns, "rows": rows, "total": row_count(dataset, t["name"])}


def _short(value, width=40):
    text = repr(value) if isinstance(value, str) else str(value)
    return text if len(text) <= width else text[: width - 1] + "…"


@functools.lru_cache(maxsize=256)
def _describe(path, mtime, table):
    """A table with types and a few sample values per column."""
    conn = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True)
    try:
        info = conn.execute(f"PRAGMA table_info({quote(table)})").fetchall()
        columns, rows = run(conn, f"SELECT * FROM {quote(table)} LIMIT 60", seconds=10)
    finally:
        conn.close()
    lines = []
    for i, col in enumerate(info):
        seen = []
        for row in rows:
            v = row[i]
            if v is not None and v != "" and v not in seen:
                seen.append(v)
            if len(seen) == 3:
                break
        sample = ", ".join(_short(v) for v in seen)
        lines.append(f"  {col[1]} {(col[2] or '').upper()}" + (f"  -- e.g. {sample}" if sample else ""))
    return lines


def schema_text(dataset, focus=None):
    """Schema for a prompt: focus tables in detail, the others as a list of column names."""
    path = path_of(dataset).resolve()
    mtime = path.stat().st_mtime
    all_tables = tables(dataset)
    focus_set = {f.lower() for f in focus} if focus else None
    if focus_set is None or len(all_tables) <= 8:
        focus_set = {t["name"].lower() for t in all_tables}
    detailed, brief = [], []
    for t in all_tables:
        if t["name"].lower() in focus_set:
            count = row_count(dataset, t["name"])
            head = f"TABLE {t['name']}" + (f" ({count:,} rows)" if count is not None else "")
            detailed.append("\n".join([head] + _describe(str(path), mtime, t["name"])))
        else:
            brief.append(f"TABLE {t['name']}: " + ", ".join(c["name"] for c in t["columns"]))
    text = "\n\n".join(detailed)
    if brief:
        text += "\n\nOther tables in this dataset (columns only):\n" + "\n".join(brief)
    return text


def catalog_text(max_columns=12):
    """All datasets with their tables, for dataset retrieval."""
    blocks = []
    for name in dataset_paths():
        lines = [f"DATASET {name}"]
        for t in tables(name):
            cols = [c["name"] for c in t["columns"]]
            shown = ", ".join(cols[:max_columns]) + (", …" if len(cols) > max_columns else "")
            lines.append(f"  {t['name']}({shown})")
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks)
