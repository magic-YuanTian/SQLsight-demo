# SQLsight

Steerable text-to-SQL generation via an interactive workflow and data transformation animations.

**Demo Video:** https://youtu.be/2ppgmEdrlgI

**Live Demo:** https://yuan-tian.com/demo/sqlsight



SQLsight answers a data question with a workflow that you can steer and verify.

- **Interactive workflow.** The steps of the agent are laid out as a tree on a canvas. A decision that changes the answer appears as a choice on the step it concerns, and each reading is previewed with the rows it produces. Any step can be edited in plain language.
- **Data transformation animations.** After the workflow runs, an animation traces a few rows of the answer from the source tables through every step, so the answer can be checked without reading SQL.

## Setup

Requires Python 3.10 or later.

Download the code: [SQLsight.zip](https://drive.google.com/file/d/10hCcPy17TguBj3beZyKFvAxEvlh4wiHN/view?usp=sharing), then unpack and install it:

```bash
unzip SQLsight.zip
cd SQLsight
pip install -r requirements.txt
```

1. Place the SQLite databases to query in `databases/`, one file per dataset.
2. Configure the language model through the environment: `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` for an OpenAI-compatible chat endpoint.
3. Start the server and open http://127.0.0.1:8000.

```bash
python -m sqlsight
```

## How to use it

1. Ask a question in plain language. SQLsight retrieves the datasets that could answer it; inspect them and confirm one.
2. Review the drafted workflow. Where the question can be read in two ways, compare the rows of each reading and confirm the one you mean. Edit, add or delete steps, on the canvas or by typing what to change.
3. Run the workflow. Each step becomes one common table expression that is executed and checked against the output the step promises.
4. Click a step to see what it did, or click **Answer** to follow the traced rows through the whole workflow. The SQL of every step is one click away.
