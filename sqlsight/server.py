"""HTTP interface of SQLsight."""
import json
import sqlite3
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import agent, db, llm

WEB = Path(__file__).resolve().parent.parent / "web"
app = FastAPI(title="SQLsight")


class Question(BaseModel):
    question: str


class Draft(BaseModel):
    question: str
    dataset: str
    tables: list[str] = []


class Revision(Draft):
    workflow: dict
    instruction: str


class Run(BaseModel):
    question: str
    dataset: str
    steps: list[dict]
    cache: dict = {}


class Message(BaseModel):
    question: str
    message: str


def guarded(call):
    try:
        return call()
    except KeyError as err:
        raise HTTPException(404, str(err.args[0])) from None
    except (llm.ModelError, sqlite3.Error) as err:
        raise HTTPException(502, str(err)) from None


@app.get("/api/datasets")
def datasets():
    return db.list_datasets()


@app.get("/api/datasets/{dataset}")
def dataset(dataset: str):
    return guarded(lambda: {"name": dataset, "tables": db.tables(dataset)})


@app.get("/api/datasets/{dataset}/{table}")
def rows(dataset: str, table: str, limit: int = 50, offset: int = 0):
    return guarded(lambda: db.table_rows(dataset, table, min(limit, 200), offset))


@app.post("/api/retrieve")
def retrieve(body: Question):
    return guarded(lambda: {"candidates": agent.retrieve(body.question)})


@app.post("/api/draft")
def draft(body: Draft):
    return guarded(lambda: agent.draft(body.question, body.dataset, body.tables))


@app.post("/api/revise")
def revise(body: Revision):
    return guarded(lambda: agent.revise(body.question, body.dataset, body.tables, body.workflow, body.instruction))


@app.post("/api/route")
def route(body: Message):
    """Decide whether a message changes the current plan or asks a new question."""
    def decide():
        reply = llm.complete_json(f"""An analyst is working on the data question "{body.question}" and now writes:

"{body.message}"

Is this a change to how the current question is answered, or a new question? Return JSON only: {{"kind": "change"}} or {{"kind": "question"}}""")
        return {"kind": "question" if reply.get("kind") == "question" else "change"}
    return guarded(decide)


@app.post("/api/run")
def run(body: Run):
    def events():
        try:
            for event in agent.run(body.question, body.dataset, body.steps, body.cache):
                yield json.dumps(event, default=str) + "\n"
        except (agent.StepFailed, llm.ModelError, sqlite3.Error, KeyError) as err:
            yield json.dumps({"type": "error", "message": str(err)}) + "\n"
    return StreamingResponse(events(), media_type="application/x-ndjson")


@app.get("/")
def index():
    return FileResponse(WEB / "index.html")


app.mount("/", StaticFiles(directory=WEB), name="web")
