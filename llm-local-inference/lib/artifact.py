"""THE atomic artifact writer for this unit's generators (docs/d023).

Contract:

- ATOMIC SUBSTITUTION: content is written to `<out>.tmp` and renamed into
  place — a failed or partial write never clobbers the live artifact.
- DEFAULT IS REPLACE: generators are the source of truth; a rerun overwrites
  the deployed artifact. There is no dry-run/plan mode (docs/d058).
- CANONICAL (JSON manifests): `write_json_artifact` applies the docs/d050
  schema-aware ordering on top of the atomic write, so a rerun over unchanged
  inputs is byte-identical.
"""

import os
from pathlib import Path

from canonical_json import serialize_artifact


def write_artifact(out, text):
    """Atomically write `text` to `out` (tmp + replace), returning the path."""
    path = Path(out)
    tmp = Path(f"{path}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)
    return str(path)


def write_json_artifact(out, value):
    """JSON-manifest writer: canonical serialization fused with the atomic
    write at the one choke point (docs/d050, docs/d023)."""
    return write_artifact(out, serialize_artifact(value))
