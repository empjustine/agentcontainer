"""Structured logging shared by this repo's python tools: one JSON object per
line; stdout by default, stderr for a tool whose stdout is a payload.

    {"msg":"...","key":"value","ts":1756824000000,"severityNumber":9,"tool":"llm-local-inference/upkeep"}

`msg` leads and this kernel's three fields trail it, so the event is what a
truncated view keeps. `ts` is Unix epoch MILLISECONDS as a number and
`severityNumber` is OpenTelemetry's SeverityNumber, so a reader compares
numbers where it used to match level words (docs/d151 owns the record shape,
its field order and the canonical ranges).

Env:
    LOG_FORMAT  json|logfmt   (default: json)
    LOG_TOOL    component name (default "python"; set per tool with set_tool(),
                e.g. log.set_tool("llm-local-inference/upkeep"))

Level filtering is the consumer's job (docs/d045, reaffirmed by docs/d060):
nothing is dropped here. A tool logs the useful-but-noisy detail at `debug`
unconditionally instead of growing a --verbose branch, and whoever reads the
stream prunes it (`jq 'select(.severityNumber >= 5)'`, or one band with
`jq 'select(.severityNumber >= 17)'`). docs/d045 owns the rest of the contract
(static labels, structured fields, full cause chains).
Stream is stdout by default; a script whose stdout IS the machine-consumed
payload calls set_stream(sys.stderr) once at startup so logs cannot interleave
with the payload (docs/d045).

Usage from a PEP-723 `uv run` script (the script's dir is on sys.path, its
`lib/` is not — bootstrap by inserting this folder's own lib):

    import pathlib, sys
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent / "lib"))
    import log
    log.set_tool("llm-local-inference/upkeep")
    log.info("pulled repo", repo="org/name", revision="abc123")
"""
import json
import os
import re
import sys
import time
import traceback

_tool = None
_stream = None

# Optional OTel bridge installed by lib/otel.py; log.py stays stdlib-only when
# no telemetry endpoint is configured.
_otel_emitter = None
_otel_context = None


def set_otel_emitter(emitter) -> None:
    global _otel_emitter
    _otel_emitter = emitter


def set_otel_context(provider) -> None:
    global _otel_context
    _otel_context = provider

# The one policy for structured fields (docs/d045): exceptions in fields
# serialize as structured objects — name, message, traceback, and the explicit
# __cause__ chain — never as interpolated prose. python's implicit __context__
# is left out: it fires for ANY exception raised inside an except block, which
# would attach unrelated noise to every logged failure. Plain dicts, lists and
# primitives recurse so a field keeps its shape.
_MAX_DEPTH = 8


def _serialize(obj, depth=0):
    if depth >= _MAX_DEPTH:
        if isinstance(obj, BaseException):
            return {"name": type(obj).__name__, "message": str(obj)}
        if isinstance(obj, (list, tuple)):
            return "[max depth]"
        if isinstance(obj, dict):
            return {"[max depth]": True}
        return obj
    if isinstance(obj, BaseException):
        out = {"name": type(obj).__name__, "message": str(obj)}
        tb = "".join(traceback.format_exception(type(obj), obj, obj.__traceback__))
        if tb:
            out["traceback"] = tb
        if obj.__cause__ is not None:
            out["cause"] = _serialize(obj.__cause__, depth + 1)
        return out
    if isinstance(obj, (list, tuple)):
        return [_serialize(item, depth + 1) for item in obj]
    if isinstance(obj, dict):
        return {str(key): _serialize(value, depth + 1) for key, value in obj.items()}
    return obj


def _js_string(value) -> str:
    """Render a scalar as its logfmt text form."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


# OpenTelemetry SeverityNumber per level (docs/d151); the category name is
# the caller-facing spelling, the number is what reaches the wire. 0 is the
# spec's "unspecified" and no helper here can produce it.
_SEVERITY_NUMBER = {
    "trace": 1,
    "debug": 5,
    "info": 9,
    "warn": 13,
    "error": 17,
    "fatal": 21,
}


def _severity_number(level: str) -> int:
    """A level name as its SeverityNumber. An unknown level fails here rather
    than serializing no severity: a record nobody can sort is worse than a
    loud call-site bug."""
    try:
        return _SEVERITY_NUMBER[level]
    except KeyError:
        raise ValueError("unknown log level", level) from None


def set_tool(name: str) -> None:
    global _tool
    _tool = name


def set_stream(stream) -> None:
    """Route logs away from stdout when this script's stdout is a
    machine-consumed payload (docs/d045); pass sys.stderr."""
    global _stream
    _stream = stream


def emit(level: str, msg: str, **fields) -> None:
    # The event leads; the three fields this kernel fills in trail it, so a
    # reader skimming raw lines meets what happened before the bookkeeping
    # (docs/d151).
    sev = _severity_number(level)
    trailer = {
        "ts": int(time.time() * 1000),
        "severityNumber": sev,
        "tool": _tool if _tool is not None else os.environ.get("LOG_TOOL", "python"),
    }
    ctx = _otel_context() if _otel_context is not None else None
    if ctx:
        fields = {**fields, **ctx}
    fields = _serialize(fields, 0)
    if os.environ.get("LOG_FORMAT") == "logfmt":
        def val(v) -> str:
            if isinstance(v, (dict, list)):
                return json.dumps(v, ensure_ascii=False, separators=(",", ":"))
            s = _js_string(v)
            return json.dumps(s) if re.search(r'[\s"=\\]', s) or s == "" else s
        rest = " ".join(f"{k}={val(v)}" for k, v in fields.items())
        m = json.dumps(msg) if re.search(r'[\s"=\\]', msg) else msg
        trailer_text = " ".join(f"{k}={v}" for k, v in trailer.items())
        line = " ".join(part for part in (f"msg={m}", rest, trailer_text) if part)
    else:
        rec = {"msg": msg, **fields, **trailer}
        line = json.dumps(
            rec,
            ensure_ascii=False,
            separators=(",", ":"),
            default=lambda o: _serialize(o),
        )
    print(line, file=_stream if _stream is not None else sys.stdout)
    if _otel_emitter is not None:
        _otel_emitter(level, msg, fields, sev)


def debug(msg: str, **fields) -> None:
    emit("debug", msg, **fields)


def info(msg: str, **fields) -> None:
    emit("info", msg, **fields)


def warn(msg: str, **fields) -> None:
    emit("warn", msg, **fields)


def error(msg: str, **fields) -> None:
    emit("error", msg, **fields)
