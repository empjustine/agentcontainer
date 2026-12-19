"""Schema-aware canonicalization of generated manifests (docs/d050).

Serialization half only: the atomic-write contract (`write_json_artifact`,
which combines the two) lives in `lib/artifact.py`. Generators are the source
of truth (docs/d023), but a rerun over unchanged inputs must emit the same
bytes: only the dynamic maps and set-shaped collections named below are
reordered, never a recursive deep key-sort. Model-record field order is a
human-readable schema (`id` first) and inner arrays like modalities are
semantically ordered.
"""

import json


def _by_code_unit(value):
    """Code-unit order, never a locale comparison: canonical bytes must not
    depend on the host locale."""
    return value


def _is_plain_object(value):
    return isinstance(value, dict)


def _sort_keys(obj):
    """Rebuild `obj` with keys in code-unit order, copying the input."""
    return {key: obj[key] for key in sorted(obj.keys(), key=_by_code_unit)}


def _sort_models(models):
    """A provider's `models` collection is a set keyed by id: array sorted by
    id, or record map key-sorted; anything else untouched."""
    if isinstance(models, list):
        return sorted(
            models,
            key=lambda item: item.get("id", "")
            if isinstance(item, dict) and isinstance(item.get("id"), str)
            else "",
        )
    if _is_plain_object(models):
        return _sort_keys(models)
    return models


def canonicalize_manifest(doc):
    """Canonical form of a generated manifest — the docs/d050 rules in code:

    - `providers` / `provider` map keys: ascending code-unit order;
    - each entry's `models`: array sorted by `id`, or record map key-sorted;
    - `allowHosts` map keys: ascending code-unit order;
    - everything else is returned exactly as constructed.

    A shallow-reordered copy: untouched values are shared with `doc`, and the
    input is never mutated.
    """
    if not _is_plain_object(doc):
        return doc
    out = dict(doc)

    for map_key in ("providers", "provider"):
        mapping = out.get(map_key)
        if not _is_plain_object(mapping):
            continue
        sorted_map = _sort_keys(mapping)
        for entry_id, entry in list(sorted_map.items()):
            if _is_plain_object(entry) and "models" in entry:
                sorted_map[entry_id] = {**entry, "models": _sort_models(entry["models"])}
        out[map_key] = sorted_map

    hosts = out.get("allowHosts")
    if _is_plain_object(hosts):
        out["allowHosts"] = _sort_keys(hosts)

    return out


def serialize_artifact(value):
    """Canonical serialized manifest: sorted + pretty (2-space) + trailing
    newline — the format decision of docs/d050."""
    return json.dumps(canonicalize_manifest(value), ensure_ascii=False, indent=2) + "\n"
