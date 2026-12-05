"""Model access.

SQLsight needs one function, text in and text out. Configure it with either

  LLM_COMMAND   a command that reads the prompt on stdin and prints the reply, or
  LLM_BASE_URL  an OpenAI-compatible chat endpoint, with LLM_MODEL and LLM_API_KEY.
"""
import json
import os
import re
import shlex
import subprocess
import urllib.request

TIMEOUT = int(os.environ.get("LLM_TIMEOUT", "300"))


class ModelError(RuntimeError):
    pass


def complete(prompt):
    command = os.environ.get("LLM_COMMAND")
    if command:
        return _command(command, prompt)
    if os.environ.get("LLM_BASE_URL"):
        return _http(prompt)
    raise ModelError("No model is configured. Set LLM_COMMAND or LLM_BASE_URL.")


def _command(command, prompt):
    try:
        done = subprocess.run(shlex.split(command), input=prompt, capture_output=True, text=True, timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        raise ModelError("The model did not answer in time.") from None
    if done.returncode != 0:
        raise ModelError((done.stderr or done.stdout or "The model command failed.").strip()[:500])
    return done.stdout.strip()


def _http(prompt):
    body = {
        "model": os.environ.get("LLM_MODEL", ""),
        "messages": [{"role": "user", "content": prompt}],
    }
    headers = {"Content-Type": "application/json"}
    if os.environ.get("LLM_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["LLM_API_KEY"]
    url = os.environ["LLM_BASE_URL"].rstrip("/") + "/chat/completions"
    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            reply = json.load(response)
        return reply["choices"][0]["message"]["content"].strip()
    except Exception as err:
        raise ModelError(f"The model request failed: {err}") from None


def complete_json(prompt, attempts=2):
    """Ask for a JSON object and parse it, asking again once if the reply is not valid."""
    last = None
    for _ in range(attempts):
        text = complete(prompt)
        start = text.find("{")
        if start >= 0:
            try:
                return json.JSONDecoder().raw_decode(text[start:])[0]
            except json.JSONDecodeError as err:
                last = err
    raise ModelError(f"The model did not return valid JSON ({last}).")


def complete_sql(prompt):
    """Ask for one SQL statement, returned in a fenced block."""
    text = complete(prompt)
    block = re.search(r"```(?:sql|sqlite)?\s*\n(.*?)```", text, re.S | re.I)
    sql = (block.group(1) if block else text).strip()
    return sql.rstrip(";").strip()
