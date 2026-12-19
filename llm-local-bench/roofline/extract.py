#!/usr/bin/env python3
"""Roofline fact collector: read one GGUF header per served model and write
model-facts.json so the estimator never needs the model cache.

The manifest says how many bytes each file holds; the tensor table says how
they divide between trunk, layers and routed experts. Run on the host that
holds the cache, then commit the artifact.
"""

import json
import math
import os
import re
import struct
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
MODEL_DATA = ROOT / "llm-local-inference" / "07-model-entries.json"
MANIFESTS = ROOT / "llm-local-inference" / "lib" / "hf-manifests"
SERVED_CONFIG = ROOT / "llm-local-inference" / "config.d" / "10-local-llm-inference.yaml"
OUT = HERE / "model-facts.json"

GGML_TYPE = {
    0: (1, 4),
    1: (1, 2),
    2: (32, 18),
    3: (32, 20),
    6: (32, 22),
    7: (32, 24),
    8: (32, 34),
    9: (32, 36),
    10: (256, 84),
    11: (256, 110),
    12: (256, 144),
    13: (256, 176),
    14: (256, 210),
    15: (256, 292),
    16: (256, 66),
    17: (256, 74),
    18: (256, 98),
    19: (256, 50),
    20: (32, 18),
    21: (256, 110),
    22: (256, 82),
    23: (256, 136),
    24: (1, 1),
    25: (1, 2),
    26: (1, 4),
    27: (1, 8),
    28: (1, 8),
    29: (256, 56),
    30: (1, 2),
    31: (32, 18),
    32: (32, 18),
    33: (32, 18),
    34: (256, 54),
    35: (256, 66),
    36: (32, 18),
    37: (32, 18),
    38: (32, 18),
    39: (32, 17),
}

FIXED_WIDTH = {
    0: 1,
    1: 1,
    2: 2,
    3: 2,
    4: 4,
    5: 4,
    6: 4,
    7: 1,
    10: 8,
    11: 8,
    12: 8,
}

SHARD_RE = re.compile(r"-([0-9]{5})-of-([0-9]{5})[.]gguf$")
TABLE_RE = re.compile(r"(?:engram|n-?gram)[-_](.+)[.]gguf$", re.IGNORECASE)
TABLE_QUANT_PRIORITY = ["bf16", "f16", "f32", "q8_0"]


def _js_round(value):
    return math.floor(value + 0.5)


class GgufReader:
    """Chunked little-endian reader; header bodies can be many MB."""

    def __init__(self, handle):
        self.file = handle

    def bytes(self, count):
        data = self.file.read(count)
        if len(data) != count:
            raise RuntimeError("gguf: truncated header")
        return data

    def skip(self, count):
        if count <= 0:
            return
        self.file.seek(count, os.SEEK_CUR)

    def u32(self):
        return struct.unpack("<I", self.bytes(4))[0]

    def u64(self):
        return struct.unpack("<Q", self.bytes(8))[0]

    def string(self):
        length = self.u64()
        return "" if length == 0 else self.bytes(length).decode("utf-8")

    def value(self, value_type):
        if value_type == 8:
            return self.string()
        if value_type != 9:
            return self._scalar(value_type)
        elem_type = self.u32()
        count = self.u64()
        if elem_type == 8:
            for _ in range(count):
                self.skip(self.u64())
            return None
        if elem_type not in FIXED_WIDTH:
            width = GGML_TYPE.get(elem_type, (0, 0))[1]
            self.skip(count * width)
            return None
        return [self._scalar(elem_type) for _ in range(count)]

    def _scalar(self, value_type):
        width = FIXED_WIDTH.get(value_type)
        if width is None:
            raise RuntimeError(f"gguf: unknown metadata type {value_type}")
        raw = self.bytes(width)
        if value_type == 0:
            return raw[0]
        if value_type == 1:
            return struct.unpack("<b", raw)[0]
        if value_type == 2:
            return struct.unpack("<H", raw)[0]
        if value_type == 3:
            return struct.unpack("<h", raw)[0]
        if value_type == 4:
            return struct.unpack("<I", raw)[0]
        if value_type == 5:
            return struct.unpack("<i", raw)[0]
        if value_type == 6:
            return struct.unpack("<f", raw)[0]
        if value_type == 7:
            return raw[0] != 0
        if value_type == 10:
            return struct.unpack("<Q", raw)[0]
        if value_type == 11:
            return struct.unpack("<q", raw)[0]
        if value_type == 12:
            return struct.unpack("<d", raw)[0]
        return None


def read_gguf_header(path):
    with open(path, "rb") as handle:
        reader = GgufReader(handle)
        if reader.bytes(4).decode("ascii", "replace") != "GGUF":
            raise RuntimeError(f"{path}: not a gguf file")
        reader.u32()
        n_tensors = reader.u64()
        n_kv = reader.u64()
        kv = {}
        for _ in range(n_kv):
            key = reader.string()
            kv[key] = reader.value(reader.u32())
        tensors = []
        for _ in range(n_tensors):
            name = reader.string()
            n_dims = reader.u32()
            elements = 1
            for _ in range(n_dims):
                elements *= reader.u64()
            type_id = reader.u32()
            reader.u64()
            shape = GGML_TYPE.get(type_id)
            tensors.append(
                {
                    "name": name,
                    "elems": elements,
                    "bytes": (elements // shape[0]) * shape[1] if shape else 0,
                }
            )
    return {"kv": kv, "tensors": tensors}


def cache_roots():
    hf = os.environ.get("HF_HOME")
    roots = []
    if hf:
        roots.append(str(Path(hf) / "hub"))
    roots.append(str(Path.home() / ".cache" / "huggingface" / "hub"))
    return roots


def find_cached(repo, file):
    directory = f"models--{repo.replace('/', '--')}"
    for root in cache_roots():
        snapshots = Path(root) / directory / "snapshots"
        if not snapshots.is_dir():
            continue
        try:
            commits = sorted(os.listdir(snapshots))
        except OSError:
            continue
        for commit in commits:
            candidate = snapshots / commit / file
            if candidate.exists():
                return str(candidate)
    return None


def read_manifests():
    out = {}
    for name in sorted(os.listdir(MANIFESTS)):
        if not name.endswith(".json"):
            continue
        manifest = json.loads((Path(MANIFESTS) / name).read_text(encoding="utf-8"))
        out[manifest["repo"]] = manifest
    return out


def manifest_size(manifests, repo, file):
    manifest = manifests.get(repo)
    if not manifest:
        return None
    for entry in manifest.get("files", []):
        if entry.get("path") == file:
            return entry.get("size")
    return None


def read_served_context():
    try:
        cfg = json.loads(Path(SERVED_CONFIG).read_text(encoding="utf-8"))
        out = {}
        for entry in (cfg.get("models") or {}).values():
            ctx = (entry.get("capabilities") or {}).get("context")
            if ctx is None:
                ctx = (entry.get("metadata") or {}).get("contextWindow")
            if ctx:
                metadata = entry.get("metadata") or {}
                out[metadata.get("id", "")] = ctx
        return out
    except Exception:  # noqa: BLE001 - an absent/unreadable config is an ordinary answer
        return {}


def is_expert_tensor(name):
    return "_exps" in name or "_expert" in name


def facts_of(header, file_bytes):
    kv = header["kv"]
    tensors = header["tensors"]
    arch = kv.get("general.architecture")

    def get(name):
        return kv.get(f"{arch}.{name}")

    n_layers = get("block_count")
    if not isinstance(n_layers, int) or isinstance(n_layers, bool) or n_layers <= 0:
        raise RuntimeError(f"gguf: {arch or 'unknown'} has no block_count")
    embd = get("embedding_length")
    head_count = get("attention.head_count")
    head_kv_raw = get("attention.head_count_kv")
    if isinstance(head_kv_raw, list):
        head_kv = head_kv_raw
    else:
        head_kv = [head_kv_raw if head_kv_raw is not None else head_count] * n_layers
    key_length = get("attention.key_length")
    if key_length is None:
        key_length = _js_round(embd / head_count)
    value_length = get("attention.value_length")
    if value_length is None:
        value_length = key_length
    sliding_window = get("attention.sliding_window")
    swa_pattern = get("attention.sliding_window_pattern")

    per_layer = [
        {"bytes": 0, "expertBytes": 0, "elems": 0, "expertElems": 0}
        for _ in range(n_layers)
    ]
    trunk_bytes = 0
    trunk_elems = 0
    input_bytes = 0
    input_elems = 0
    for tensor in tensors:
        match = re.match(r"^blk\.(\d+)\.", tensor["name"])
        if not match:
            trunk_bytes += tensor["bytes"]
            trunk_elems += tensor["elems"]
            if tensor["name"].startswith(
                "token_embd"
            ) or tensor["name"].startswith("per_layer_token_embd"):
                input_bytes += tensor["bytes"]
                input_elems += tensor["elems"]
            continue
        index = int(match.group(1))
        if index < 0 or index >= len(per_layer):
            continue
        layer = per_layer[index]
        layer["bytes"] += tensor["bytes"]
        layer["elems"] += tensor["elems"]
        if is_expert_tensor(tensor["name"]):
            layer["expertBytes"] += tensor["bytes"]
            layer["expertElems"] += tensor["elems"]

    table_bytes = sum(layer["bytes"] for layer in per_layer) + trunk_bytes
    if table_bytes <= 0:
        raise RuntimeError(f"gguf: the tensor table carries no bytes ({arch})")
    if all(layer["bytes"] == 0 for layer in per_layer):
        raise RuntimeError(f"gguf: no block tensors for {n_layers} layers ({arch})")
    scale = file_bytes / table_bytes
    if isinstance(swa_pattern, list):
        swa_per_layer = [bool(value) for value in swa_pattern]
    else:
        swa_per_layer = [bool(sliding_window)] * n_layers
    key_swa = get("attention.key_length_swa")
    if key_swa is None:
        key_swa = key_length
    value_swa = get("attention.value_length_swa")
    if value_swa is None:
        value_swa = value_length
    recurrent_layers = get("attention.recurrent_layers")
    full_attn_interval = get("full_attention_interval") or 0

    def has_cache(index):
        if isinstance(recurrent_layers, list):
            heads = head_kv[index] if index < len(head_kv) else 0
            recurrent = recurrent_layers[index] if index < len(recurrent_layers) else None
            return recurrent is not None and int(recurrent) == 0 and heads > 0
        if full_attn_interval > 0:
            return (index + 1) % full_attn_interval == 0
        return True

    def swa_at(index):
        return swa_per_layer[index] if index < len(swa_per_layer) else False

    def head_heads(index):
        return head_kv[index] if index < len(head_kv) else 0

    return {
        "arch": arch,
        "fileBytes": file_bytes,
        "layers": n_layers,
        "embd": embd,
        "headCount": head_count,
        "experts": get("expert_count") or 0,
        "expertsUsed": get("expert_used_count") or 0,
        "expertsShared": get("expert_shared_count") or 0,
        "ctxNative": get("context_length"),
        "nextnPredictLayers": get("nextn_predict_layers") or 0,
        "slidingWindow": sliding_window,
        "trunkBytes": _js_round(trunk_bytes * scale),
        "inputEmbeddingBytes": _js_round(input_bytes * scale),
        "inputEmbeddingElems": input_elems,
        "outputElems": trunk_elems - input_elems,
        "outputBytes": _js_round(trunk_bytes * scale) - _js_round(input_bytes * scale),
        "layerBytes": [_js_round(layer["bytes"] * scale) for layer in per_layer],
        "layerExpertBytes": [
            _js_round(layer["expertBytes"] * scale) for layer in per_layer
        ],
        "layerKvElemsK": [
            head_heads(index) * (key_swa if swa_at(index) else key_length)
            if has_cache(index)
            else 0
            for index in range(len(head_kv))
        ],
        "layerKvElemsV": [
            head_heads(index) * (value_swa if swa_at(index) else value_length)
            if has_cache(index)
            else 0
            for index in range(len(head_kv))
        ],
        "layerElems": [layer["elems"] for layer in per_layer],
        "layerExpertElems": [layer["expertElems"] for layer in per_layer],
        "layerCtxCap": [
            sliding_window if has_cache(index) and swa_at(index) and sliding_window else 0
            for index in range(n_layers)
        ],
    }


def layer_ids_of(header):
    ids = set()
    for tensor in header["tensors"]:
        match = re.match(r"^blk\.(\d+)\.", tensor["name"])
        if match:
            ids.add(int(match.group(1)))
    return sorted(ids)


def file_size(path):
    return Path(path).stat().st_size


def shard_group(file):
    match = SHARD_RE.search(file)
    if not match:
        return [file]
    width = len(match.group(1))
    total = match.group(2)
    head = file[: match.start()]
    return [
        f"{head}-{str(index + 1).zfill(width)}-of-{total}.gguf"
        for index in range(int(total))
    ]


def merge_headers(headers):
    kv = {}
    for header in headers:
        for key, value in header["kv"].items():
            if key not in kv:
                kv[key] = value
    tensors = []
    for header in headers:
        tensors.extend(header["tensors"])
    return {"kv": kv, "tensors": tensors}


def group_bytes(manifests, repo, shards, cached):
    total = 0
    for shard, cached_path in zip(shards, cached):
        size = manifest_size(manifests, repo, shard)
        total += size if size is not None else file_size(cached_path)
    return total


def _path_collation_key(value):
    return (value.casefold(), value.swapcase())


def table_rank(path):
    base = path.split("/")[-1]
    match = TABLE_RE.search(base)
    tag = match.group(1).lower() if match else ""
    if tag in TABLE_QUANT_PRIORITY:
        return TABLE_QUANT_PRIORITY.index(tag)
    return len(TABLE_QUANT_PRIORITY)


def served_shards(manifests, repo, file):
    declared = shard_group(file)
    if len(declared) < 2:
        return declared
    shipped = {entry["path"] for entry in manifests.get(repo, {}).get("files", [])}
    missing = [shard for shard in declared if shard not in shipped]
    if not missing:
        return declared
    last = declared[-1]
    if len(missing) != 1 or missing[0] != last:
        raise RuntimeError(
            f"model {repo} is missing shards {','.join(missing)} from its committed hf-manifest"
        )
    tables = sorted(
        [
            entry["path"]
            for entry in manifests.get(repo, {}).get("files", [])
            if TABLE_RE.search(entry["path"])
        ],
        key=lambda path: (table_rank(path), _path_collation_key(path)),
    )
    if not tables:
        raise RuntimeError(
            f"model {repo} needs an Engram or n-gram GGUF to replace missing shard {last}"
        )
    return [*declared[:-1], tables[0]]


def main():
    data = json.loads(Path(MODEL_DATA).read_text(encoding="utf-8"))
    manifests = read_manifests()
    served_ctx = read_served_context()
    models = []
    missing = []
    for entry in data["models"]:
        parts = entry["hf-repo"].split(":", 1)
        repo = parts[0]
        quant = parts[1] if len(parts) > 1 else None
        file = entry["model"]
        shards = served_shards(manifests, repo, file)
        cached_shards = [find_cached(repo, shard) for shard in shards]
        absent = [shard for shard, found in zip(shards, cached_shards) if not found]
        if absent:
            missing.append(f"{entry['hf-repo']} {', '.join(absent)}")
            continue
        shard_paths = [path for path in cached_shards if path]
        facts = facts_of(
            merge_headers([read_gguf_header(path) for path in shard_paths]),
            group_bytes(manifests, repo, shards, shard_paths),
        )
        draft = entry.get("model-draft")
        draft_shards = served_shards(manifests, repo, draft) if draft else []
        draft_cached = [find_cached(repo, shard) for shard in draft_shards]
        draft_complete = bool(draft_cached) and all(draft_cached)
        draft_paths = [path for path in draft_cached if path]
        draft_header = (
            merge_headers([read_gguf_header(path) for path in draft_paths])
            if draft_complete
            else None
        )
        draft_bytes = (
            group_bytes(manifests, repo, draft_shards, draft_paths)
            if draft_complete
            else manifest_size(manifests, repo, draft)
            if draft
            else None
        )
        draft_facts = (
            facts_of(draft_header, draft_bytes)
            if draft_header and draft_bytes is not None
            else None
        )
        draft_layers = layer_ids_of(draft_header) if draft_header else []
        model = {
            "id": entry["hf-repo"],
            "repo": repo,
            "quant": quant,
            "file": file,
            "servedContext": served_ctx.get(entry["hf-repo"])
            or facts["ctxNative"]
            or 8192,
            "cacheTypeK": entry.get("cache-type-k", "f16"),
            "cacheTypeV": entry.get("cache-type-v", "f16"),
            "speculative": "SPEC_MTP" in (entry.get("__argv") or "")
            or entry.get("spec-type") == "draft-mtp",
        }
        model.update(facts)
        model["draft"] = (
            {
                "file": draft,
                "bytes": draft_bytes,
                "kvK": [
                    draft_facts["layerKvElemsK"][index]
                    if draft_facts and index < len(draft_facts["layerKvElemsK"])
                    else 0
                    for index in draft_layers
                ]
                if draft_facts
                else [],
                "kvV": [
                    draft_facts["layerKvElemsV"][index]
                    if draft_facts and index < len(draft_facts["layerKvElemsV"])
                    else 0
                    for index in draft_layers
                ]
                if draft_facts
                else [],
                "ctxWindows": [
                    draft_facts["layerCtxCap"][index]
                    if draft_facts and index < len(draft_facts["layerCtxCap"])
                    else 0
                    for index in draft_layers
                ]
                if draft_facts
                else [],
            }
            if draft
            else None
        )
        models.append(model)
    Path(OUT).write_text(
        json.dumps({"from": "07-model-entries.json", "models": models}, ensure_ascii=False, indent="\t")
        + "\n",
        encoding="utf-8",
    )
    print(f"wrote {OUT}: {len(models)} models")
    if missing:
        print("not in the local cache (" + str(len(missing)) + "):\n  " + "\n  ".join(missing))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
