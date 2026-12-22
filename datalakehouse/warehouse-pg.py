#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["pg8000"]
# ///
"""
warehouse-pg.py — MotherDuck's Postgres endpoint as a warehouse transport.

WHY this exists (docs/d290): `md:` needs the MotherDuck DuckDB extension, and
DuckDB publishes no `linux_arm64_android` build of it, so a Termux host can never
attach a MotherDuck database. MotherDuck also answers the Postgres wire protocol,
and a pure-python client needs no binary and no extension — the one transport
that exists on every host this unit runs on.

WHY a plan instead of SQL built here: which column is a TIMESTAMP and what the
change hash covers are decided once, in the jq that emits both the native
statement and this plan. A second copy of that knowledge here would drift from
the native path, and a row's identity would then depend on which transport
landed it.

WHY the conversions run server-side: the INSERT carries the same expressions the
native path runs, and the endpoint executes DuckDB SQL inside MotherDuck, so a
row's `row_hash` is minted by the warehouse's own engine — the same value an
`md:` run mints.

Usage:
  warehouse-pg.py --print-config
  warehouse-pg.py sqlite-columns <history.db>
  warehouse-pg.py sqlite-ids <history.db> <column>
  warehouse-pg.py describe <db> <schema.table>
  warehouse-pg.py count <db> <schema.table>
  warehouse-pg.py sync --plan FILE (--source-sqlite PATH | --source-ndjson PATH)
                       [--dry] [--no-backfill] [--batch N]
  warehouse-pg.py prune --plan FILE --ids FILE

The plan is JSON:
  {"db": "atuin", "target": "main.history", "key": "id",
   "columns": [{"name": "id", "type": "VARCHAR", "expr": "r.\\"id\\""}],
   "row_hash": {"column": "row_hash", "type": "VARCHAR", "expr": "md5(...)"},
   "backfill": "md5(...)"}
A column without `expr` arrives as a parameter and is cast to `type` server-side;
`r.<col>` refers to the parameter row.

Env: motherduck_token (MOTHERDUCK_TOKEN accepted), MOTHERDUCK_PG_HOST,
     MOTHERDUCK_PG_PORT, WAREHOUSE_PG_BATCH.
Exit: 64 usage, 65 no token, 3 source unreadable.
"""

import argparse
import json
import os
import re
import ssl
import sys

DEFAULT_HOST = "pg.us-east-1-aws.motherduck.com"
DEFAULT_PORT = 5432


def env_or(*names, default=""):
    for name in names:
        value = os.environ.get(name)
        if value:
            return value
    return default


def fail(code, message):
    # The usage block names each status; a bare sys.exit(message) would answer 1.
    print(f"warehouse-pg: {message}", file=sys.stderr)
    sys.exit(code)


def config():
    return {
        "host": env_or("MOTHERDUCK_PG_HOST", default=DEFAULT_HOST),
        "port": int(env_or("MOTHERDUCK_PG_PORT", default=str(DEFAULT_PORT))),
        "token": bool(env_or("motherduck_token", "MOTHERDUCK_TOKEN")),
        "batch": int(env_or("WAREHOUSE_PG_BATCH", default="200")),
    }


def connect(db):
    """One connection to `md:<db>`, held for the whole command.

    WHY one: the endpoint asks for long-lived connections rather than one per
    statement, and a batch is a sequence of statements against one database.
    """
    from pg8000 import dbapi

    token = env_or("motherduck_token", "MOTHERDUCK_TOKEN")
    if not token:
        fail(65, "set motherduck_token (MotherDuck access token)")
    cfg = config()
    try:
        return dbapi.connect(
            host=cfg["host"],
            port=cfg["port"],
            database=f"md:{db}",
            user="postgres",
            password=token,
            ssl_context=ssl.create_default_context(),
            timeout=60,
        )
    except Exception as exc:  # noqa: BLE001 - a driver refusal is this boundary's answer
        # The endpoint names what is wrong (token, missing database, TLS); a
        # traceback would bury it under pg8000 frames, and its dict carries the
        # sentence in "M" beside the SQLSTATE.
        detail = exc.args[0] if exc.args else None
        message = detail.get("M", detail) if isinstance(detail, dict) else exc
        fail(1, f"cannot reach md:{db} at {cfg['host']}: {message}")


def qident(name):
    return '"' + name.replace('"', '""') + '"'


IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# A SQL type name, optionally with a size: VARCHAR(255), DECIMAL(10, 2).
TYPE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(\s*\(\s*\d+\s*(,\s*\d+\s*)?\))?$")


def ident(value, field):
    # qident makes any string safe to interpolate, but a name the plan never
    # agreed on is a usage error at this boundary, not a quoted identifier the
    # warehouse answers with an error.
    if not isinstance(value, str) or not IDENT.match(value):
        fail(64, f"{field} is not a plain identifier: {value!r}")
    return value


def sqltype(value, field):
    if not isinstance(value, str) or not TYPE.match(value):
        fail(64, f"{field} is not a SQL type name: {value!r}")
    return value


def split_target(target):
    """A schema.table string into its validated parts."""
    if not isinstance(target, str):
        fail(64, f"target must be a string: {target!r}")
    parts = target.split(".")
    if len(parts) != 2:
        fail(64, f"target must be schema.table: {target!r}")
    return ident(parts[0], "target"), ident(parts[1], "target")


def qtarget(target):
    """A schema.table string quoted for direct interpolation into SQL."""
    schema, table = split_target(target)
    return f"{qident(schema)}.{qident(table)}"


def run(conn, sql, params=None):
    cur = conn.cursor()
    try:
        cur.execute(sql, params or ())
        rows = cur.fetchall() if cur.description else []
        conn.commit()
        return rows
    finally:
        cur.close()


def describe(conn, db, target):
    """The target's columns as [{name,type}], empty when the table is absent.

    WHY duckdb_columns() and not DESCRIBE: it answers DuckDB's own type names
    (VARCHAR, TIMESTAMP, DOUBLE) — the vocabulary a CREATE built from the plan
    uses — and it answers [] for a table that does not exist yet, where DESCRIBE
    raises and would make a first run indistinguishable from a broken target.
    The database filter is required: one connection sees every catalog, so a
    same-named table in a neighbour database would be read as the target's.
    """
    schema, table = split_target(target)
    rows = run(
        conn,
        "SELECT column_name, data_type FROM duckdb_columns() "
        "WHERE database_name = %s AND schema_name = %s AND table_name = %s "
        "ORDER BY column_index",
        [db, schema, table],
    )
    return [{"name": row[0], "type": row[1]} for row in rows]


def sqlite_type(declared):
    """sqlite's declared type -> the name DuckDB's sqlite scanner reports.

    WHY map rather than pass the declaration through: an atuin column added
    later gets its target type from this answer, so it has to match what an
    `ATTACH (TYPE sqlite)` run would have said — otherwise the same host creates
    the column as TEXT through one transport and BIGINT through the other.
    """
    base = declared.strip().upper()
    if not base:
        return "BLOB"
    if "INT" in base:
        return "BIGINT"
    if "CHAR" in base or "CLOB" in base or "TEXT" in base:
        return "VARCHAR"
    if "BLOB" in base:
        return "BLOB"
    if "REAL" in base or "FLOA" in base or "DOUB" in base:
        return "DOUBLE"
    if "TIME" in base or "DATE" in base:
        return "TIMESTAMP"
    if "NUM" in base or "DEC" in base:
        return "DOUBLE"
    return "VARCHAR"


def sqlite_read(path):
    """A read-only connection whose text comes back as str, or a clean exit."""
    import sqlite3

    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        conn.text_factory = lambda b: b.decode("utf-8", "replace")
        conn.execute("SELECT 1 FROM history LIMIT 1")
    except sqlite3.Error as exc:
        fail(3, f"cannot read {path}: {exc}")
    return conn


def sqlite_columns(path):
    import sqlite3

    conn = sqlite_read(path)
    try:
        rows = conn.execute("PRAGMA table_info(history)").fetchall()
    except sqlite3.Error as exc:
        fail(3, f"cannot read {path}: {exc}")
    finally:
        conn.close()
    if not rows:
        fail(3, f"no history table in {path}")
    return [{"name": row[1], "type": sqlite_type(row[2])} for row in rows]


def sqlite_rows(path, columns):
    """Yield each history row's parameters, in the plan's column order."""
    import sqlite3

    conn = sqlite_read(path)
    try:
        cursor = conn.execute("SELECT * FROM history")
        names = [d[0] for d in cursor.description]
        missing = [c["name"] for c in columns if c["name"] not in names]
        if missing:
            fail(3, f"{path} has no column(s) {', '.join(missing)}")
        order = [names.index(c["name"]) for c in columns]
        for row in cursor:
            yield [row[i] for i in order]
    except sqlite3.Error as exc:
        fail(3, f"cannot read {path}: {exc}")
    finally:
        conn.close()


def ndjson_rows(path, columns):
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            record = json.loads(line)
            yield [record.get(c["name"]) for c in columns]


def plan_columns(plan):
    """Every column the target must carry: the payload plus the change hash."""
    columns = list(plan["columns"])
    if plan.get("row_hash"):
        columns.append(
            {"name": plan["row_hash"]["column"], "type": plan["row_hash"]["type"]}
        )
    return columns


def ensure_target(conn, plan, existing):
    """Create or widen the target so the INSERT's columns exist.

    WHY the plan owns each type: a column atuin adds later is created here and
    older rows keep NULL, which is the native path's behaviour (d203). Taking the
    type from the plan (not from the row) keeps the two transports in step.
    """
    wanted = plan_columns(plan)
    if not existing:
        schema, _table = split_target(plan["target"])
        run(conn, f"CREATE SCHEMA IF NOT EXISTS {qident(schema)}")
        cols = ", ".join(f"{qident(c['name'])} {c['type']}" for c in wanted)
        run(
            conn,
            f"CREATE TABLE {qtarget(plan['target'])} ({cols}, PRIMARY KEY ({qident(plan['key'])}))",
        )
        return
    seen = {c["name"] for c in existing}
    added = 0
    for column in wanted:
        if column["name"] in seen:
            continue
        run(
            conn,
            f"ALTER TABLE {qtarget(plan['target'])} ADD COLUMN {qident(column['name'])} {column['type']}",
        )
        added += 1
    if added:
        print(
            f"warehouse-pg: {plan['target']} gained {added} column(s)", file=sys.stderr
        )


def insert_statement(plan, nrows):
    """One multi-row INSERT with the plan's expressions applied per row.

    WHY VALUES with a row alias: the endpoint bans temp tables and cannot read a
    client file, so parameters in the converting statement are the only way to
    hand a row to the warehouse's own engine.
    """
    names = [c["name"] for c in plan["columns"]]
    # A parameter is materialized with the SOURCE type the plan names, so each
    # `r.<col>` has exactly the type `s.<col>` had under the native path and the
    # plan's expressions can be copied verbatim. Typed parameters are also what
    # the endpoint needs: an untyped one makes it refuse to describe the
    # statement ("ambiguous result column types").
    slot = (
        "("
        + ", ".join(
            [f"CAST(%s AS {c.get('source_type', 'VARCHAR')})" for c in plan["columns"]]
        )
        + ")"
    )
    select = [
        c.get("expr") or f"CAST(r.{qident(c['name'])} AS {c['type']})"
        for c in plan["columns"]
    ]
    out_names = list(names)
    if plan.get("row_hash"):
        out_names.append(plan["row_hash"]["column"])
        select.append(plan["row_hash"]["expr"])
    return (
        f"INSERT INTO {qtarget(plan['target'])} ({', '.join(qident(n) for n in out_names)}) "
        f"SELECT {', '.join(select)} FROM (VALUES {', '.join([slot] * nrows)}) "
        f"AS r({', '.join(qident(n) for n in names)}) "
        f"ON CONFLICT ({qident(plan['key'])}) DO NOTHING"
    )


def count(conn, target):
    return run(conn, f"SELECT count(*) FROM {qtarget(target)}")[0][0]


def backfill(conn, plan):
    """Fill row_hash on rows that landed before the column existed.

    WHY one UPDATE behind a NULL predicate: a hashed row keeps its version, so
    the cost is one version per repaired row, never a rewrite of the table
    (d289). The gain is read from the target, not assumed from the statement.
    """
    column = qident(plan["row_hash"]["column"])
    before = run(conn, f"SELECT count(*) FROM {qtarget(plan['target'])} WHERE {column} IS NULL")[
        0
    ][0]
    if before:
        run(
            conn,
            f"UPDATE {qtarget(plan['target'])} AS t SET {column} = {plan['backfill']} WHERE t.{column} IS NULL",
        )
    after = run(conn, f"SELECT count(*) FROM {qtarget(plan['target'])} WHERE {column} IS NULL")[
        0
    ][0]
    return {"null": before, "remaining": after}


def prune(conn, plan, key_values):
    """Erase warehouse rows no synced source still carries.

    WHY the client decides: the endpoint cannot see the client's sqlite files, so
    the caller's union of ids is the only statement of authority, and a
    per-source mirror would erase every row the other source holds.
    """
    column = qident(plan["key"])
    remote = {
        str(row[0]) for row in run(conn, f"SELECT {column} FROM {qtarget(plan['target'])}")
    }
    gone = sorted(remote - {str(v) for v in key_values})
    for start in range(0, len(gone), 500):
        chunk = gone[start : start + 500]
        run(
            conn,
            f"DELETE FROM {qtarget(plan['target'])} WHERE {column} IN "
            f"({', '.join(['%s'] * len(chunk))})",
            chunk,
        )
    return len(gone)


def validate_plan(plan):
    """A plan names structure, not SQL: every identifier and type in it is
    checked here, at the step that owns SQL construction. `expr` and
    `backfill` stay operator-authored SQL fragments by design (the module
    docstring); everything around them is validated before a byte reaches a
    statement, so a crafted plan fails as a usage error instead of injecting
    warehouse statements.
    """
    if not isinstance(plan, dict):
        fail(64, "plan must be a JSON object")
    if not isinstance(plan.get("db"), str) or not plan["db"]:
        fail(64, "plan field db must be a non-empty string")
    split_target(plan.get("target"))
    ident(plan.get("key"), "key")
    columns = plan.get("columns")
    if not isinstance(columns, list) or not columns:
        fail(64, "plan field columns must be a non-empty array")
    for column in columns:
        if not isinstance(column, dict):
            fail(64, "each plan column must be an object")
        ident(column.get("name"), "columns[].name")
        sqltype(column.get("type"), "columns[].type")
        if "source_type" in column:
            sqltype(column["source_type"], "columns[].source_type")
        if "expr" in column and not isinstance(column["expr"], str):
            fail(64, "columns[].expr must be a string")
    row_hash = plan.get("row_hash")
    if row_hash is not None:
        if not isinstance(row_hash, dict):
            fail(64, "plan field row_hash must be an object")
        ident(row_hash.get("column"), "row_hash.column")
        sqltype(row_hash.get("type"), "row_hash.type")
        if not isinstance(row_hash.get("expr"), str):
            fail(64, "plan field row_hash.expr must be a string")
    if "backfill" in plan and not isinstance(plan["backfill"], str):
        fail(64, "plan field backfill must be a string")


def load_plan(path):
    with open(path, encoding="utf-8") as handle:
        plan = json.load(handle)
    validate_plan(plan)
    return plan


def sync(args):
    if bool(args.source_sqlite) + bool(args.source_ndjson) != 1:
        fail(64, "sync needs exactly one of --source-sqlite or --source-ndjson")
    if args.batch < 1:
        fail(64, "--batch must be positive")
    plan = load_plan(args.plan)
    conn = connect(plan["db"])
    existing = describe(conn, plan["db"], plan["target"])
    before = count(conn, plan["target"]) if existing else 0
    if args.dry:
        rows = 0
        for _ in (
            sqlite_rows(args.source_sqlite, plan["columns"])
            if args.source_sqlite
            else ndjson_rows(args.source_ndjson, plan["columns"])
        ):
            rows += 1
        print(
            json.dumps(
                {
                    "target": f"md:{plan['db']}.{plan['target']}",
                    "dry": True,
                    "staged": rows,
                    "rows_target": before,
                }
            )
        )
        return 0

    ensure_target(conn, plan, existing)
    staged = 0
    batch = []

    def flush():
        nonlocal staged
        if not batch:
            return
        run(conn, insert_statement(plan, len(batch)), [v for row in batch for v in row])
        staged += len(batch)
        batch.clear()

    stream = (
        sqlite_rows(args.source_sqlite, plan["columns"])
        if args.source_sqlite
        else ndjson_rows(args.source_ndjson, plan["columns"])
    )
    for row in stream:
        batch.append(row)
        if len(batch) >= args.batch:
            flush()
    flush()

    after = count(conn, plan["target"])
    result = {
        "target": f"md:{plan['db']}.{plan['target']}",
        "staged": staged,
        "added": after - before,
        "same": staged - (after - before),
        "rows_target": after,
    }
    if plan.get("backfill") and not args.no_backfill:
        result["backfill"] = backfill(conn, plan)
    print(json.dumps(result))
    return 0


def prune_ids(args):
    plan = load_plan(args.plan)
    with open(args.ids, encoding="utf-8") as handle:
        keys = [line.rstrip("\n") for line in handle if line.strip()]
    conn = connect(plan["db"])
    gone = prune(conn, plan, keys)
    print(
        json.dumps(
            {
                "pruned": gone,
                "ids": len(keys),
                "rows_target": count(conn, plan["target"]),
            }
        )
    )
    return 0


def main():
    ap = argparse.ArgumentParser(prog="warehouse-pg")
    ap.add_argument("--print-config", action="store_true")
    sub = ap.add_subparsers(dest="command")
    p = sub.add_parser("describe")
    p.add_argument("db")
    p.add_argument("target")
    p = sub.add_parser("count")
    p.add_argument("db")
    p.add_argument("target")
    p = sub.add_parser("sqlite-columns")
    p.add_argument("path")
    p = sub.add_parser("sqlite-ids")
    p.add_argument("path")
    p.add_argument("column")
    p = sub.add_parser("prune")
    p.add_argument("--plan", required=True)
    p.add_argument("--ids", required=True)
    p = sub.add_parser("sync")
    p.add_argument("--plan", required=True)
    p.add_argument("--source-sqlite")
    p.add_argument("--source-ndjson")
    p.add_argument("--dry", action="store_true")
    p.add_argument("--no-backfill", action="store_true")
    p.add_argument("--batch", type=int, default=config()["batch"])
    args = ap.parse_args()

    if args.print_config:
        print(json.dumps(config()))
        return 0
    if args.command == "sqlite-columns":
        print(json.dumps(sqlite_columns(args.path)))
        return 0
    if args.command == "sqlite-ids":
        import sqlite3

        conn = sqlite_read(args.path)
        try:
            for row in conn.execute(f"SELECT {qident(args.column)} FROM history"):
                print(row[0])
        except sqlite3.Error as exc:
            fail(3, f"cannot read {args.path}: {exc}")
        finally:
            conn.close()
        return 0
    if args.command == "prune":
        return prune_ids(args)
    if args.command in ("describe", "count"):
        # A malformed target is a usage error, reported before any connection
        # or token is needed.
        split_target(args.target)
        conn = connect(args.db)
        result = (
            describe(conn, args.db, args.target)
            if args.command == "describe"
            else count(conn, args.target)
        )
        print(json.dumps(result))
        return 0
    if args.command == "sync":
        return sync(args)
    ap.print_usage(sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(main())
