#!/bin/sh
# run-all.test.sh — the pipeline driver hands every step an absolute script path.
#
# WHY: run_all.py runs each step with cwd set to this unit folder, so a
# repo-relative script path resolved against that cwd and doubled the unit
# (llm-local-inference/llm-local-inference/30-curate.py). Every relative step died
# on it while the absolute-path steps survived, which is exactly the kind of split a
# manual run reads as "that one step is broken" instead of "the driver is".
#
# The assertion is the property, not the string: each declared automatic step's
# argv names a file that EXISTS at an ABSOLUTE path inside the unit.
#
# Run: sh tests/run-all.test.sh   (from the unit folder, or via ./unit.sh)
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
unit=$(dirname "$here")

uv run --quiet --no-project python - "$unit" <<'PY'
import importlib.util
import os
import sys

unit = sys.argv[1]
spec = importlib.util.spec_from_file_location("run_all", os.path.join(unit, "run_all.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.RUN == ("10", "30", "40", "80"), mod.RUN
assert "50" in mod.SKIP, mod.SKIP
found = mod.numbered()
for number in mod.RUN:
    name = found[number]
    script = mod.argv_for(name)[-1]
    assert os.path.isabs(script), f"step {number} argv path is not absolute: {script!r}"
    assert os.path.exists(script), f"step {number} argv path does not exist: {script}"
    assert os.path.realpath(script).startswith(os.path.realpath(unit) + os.sep), script

upkeep = os.path.join(unit, "upkeep.py")
assert os.path.exists(upkeep), upkeep
print("run_all: every step's argv is an absolute path inside the unit")
PY
