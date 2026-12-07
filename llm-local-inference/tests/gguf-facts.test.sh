#!/bin/bash
# gguf-facts.test.sh — the parameter count measured off a GGUF header, and the
# facts artifact built from it (docs/d276).
#
# The measurement is the one input the size estimate cannot derive: a repo whose
# quants are all it publishes has no full-precision file to double, while its
# tensor table states the count exactly. These cases are about the three places
# it can go wrong silently:
#   - a split model counts as the SUM of its shards (llama.cpp splits by tensor,
#     so shard 1 alone is a slice of the weights, not the model);
#   - a shard past the first is DATA-ONLY — the model's KV block lives in shard 1
#     and the rest carry the three split.* keys — so an absent architecture
#     there is not a missing file (it cost a 226 GiB provisioning run its exit
#     code, and every split repo its count, while the reader called them absent);
#   - a shard the cache does not carry leaves the count OUT, so callers fall back
#     to their estimate instead of reading a short number.
#   - a split's trailing shard is sometimes PUBLISHED AS the repo's Engram table
#     (its own header says "Shard 6 of 6"), and a small-first-shard split puts no
#     tensor at all in shard 1. Both are served, neither is missing, and neither
#     is a resident weight: the table is read from storage, the empty shard holds
#     nothing, so the count is the weight shards' tensors either way.
# The synthetic GGUF keeps the test at kilobytes: no download, no hub, no
# committed artifact. It needs the `gguf` package, so a host without uv (or
# without the pinned env) skips loudly rather than failing the sweep.
if [ -z "$BASH_VERSION" ]; then exec bash "$0" "$@"; fi
set -eu
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
REPO="$(CDPATH='' cd "$UNIT/.." && pwd)"
if ! command -v uv >/dev/null 2>&1; then
	echo "skip - no uv (the header reader needs the pinned gguf/numpy env)" >&2
	exit 0
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
(cd "$REPO" && uv run --quiet python - "$UNIT" "$TMP" <<'PY'
import importlib.util
import json
import os
import pathlib
import sys

import numpy as np
from gguf import GGUFWriter

unit = pathlib.Path(sys.argv[1])
tmp = pathlib.Path(sys.argv[2])
sys.path.insert(0, str(unit / "lib"))

import gguf_header  # noqa: E402

# --- the header measurement -------------------------------------------------


def writer_for(path, name="tiny", **split):
    path.parent.mkdir(parents=True, exist_ok=True)
    writer = GGUFWriter(str(path), "llama", **split)
    writer.add_context_length(4096)
    writer.add_name(name)
    return writer


def write_gguf(path, tensors, name="tiny"):
    writer = writer_for(path, name)
    for tensor_name, dims in tensors:
        writer.add_tensor(tensor_name, np.zeros(dims, dtype=np.float32))
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()
    return path


def write_split_gguf(path, tensors, name="tiny", **split):
    """A split model as gguf-py's own writer emits it: shard 1 carries the KV
    block, every later shard only split.no/split.count/split.tensors.count.

    That asymmetry is the library's contract (GGUFWriter.add_shard_kv_data), not
    a fixture shortcut, so a synthetic shard with metadata everywhere would test
    a shape no hub ships. `small_first_shard=True` reproduces the other real
    layout: shard 1 holds the KV block alone and every tensor starts in shard 2.
    """
    writer = writer_for(path, name, **split)
    for tensor_name, dims in tensors:
        writer.add_tensor(tensor_name, np.zeros(dims, dtype=np.float32))
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()
    return path

# 4 tensors: 100x10 + 10x50 + 8x8 + 1 = 1565 parameters, at any quant.
whole = write_gguf(tmp / "whole-BF16.gguf", [
    ("blk.0.attn_q.weight", (100, 10)),
    ("blk.0.attn_k.weight", (10, 50)),
    ("blk.0.norm.weight", (8, 8)),
    ("output_norm.weight", (1,)),
])
facts = gguf_header.header_facts(whole)
print("whole", facts)
assert facts == {"arch": "llama", "ctx-native": 4096, "params": 1565}, facts
# The three scalars the preview prints are unchanged by the count.
assert gguf_header.read_header(whole) == ("llama", "tiny", 4096)

# --- the shard sum ----------------------------------------------------------

# llama.cpp splits a model by tensor, so the group's count is the sum. Read as
# shard 1 alone, this 1565-parameter model would size at 1000.
assert gguf_header.shard_group("tiny-BF16-00001-of-00003.gguf") == [
    "tiny-BF16-00001-of-00003.gguf",
    "tiny-BF16-00002-of-00003.gguf",
    "tiny-BF16-00003-of-00003.gguf",
]
assert gguf_header.shard_group("tiny-BF16.gguf") == ["tiny-BF16.gguf"]
# The DIRECTORY travels with the names: several releases file their split under
# the quant's own dir, and a basename-shaped group would probe a path nothing
# occupies, report every shard missing, and drop the repo from the facts.
assert gguf_header.shard_group("IQ2_XXS/tiny-BF16-00002-of-00003.gguf") == [
    "IQ2_XXS/tiny-BF16-00001-of-00003.gguf",
    "IQ2_XXS/tiny-BF16-00002-of-00003.gguf",
    "IQ2_XXS/tiny-BF16-00003-of-00003.gguf",
]

cache = tmp / "cache"
snapshot = cache / "models--acme--tiny-GGUF" / "snapshots" / "deadbeef"
# Filed under the quant's own directory, which is how the real split models in
# 07-model-entries.json are laid out: the group must keep that prefix.
split_dir = snapshot / "IQ2_XXS"
write_split_gguf(split_dir / "tiny-BF16.gguf", [
    ("blk.0.attn_q.weight", (100, 10)),
    ("blk.0.attn_k.weight", (10, 50)),
    ("blk.0.norm.weight", (8, 8)),
    ("output_norm.weight", (1,)),
], split_max_tensors=2)
shard1 = split_dir / "tiny-BF16-00001-of-00002.gguf"
shard2 = split_dir / "tiny-BF16-00002-of-00002.gguf"
assert shard1.is_file() and shard2.is_file(), list(split_dir.iterdir())# The premise, pinned: shard 2 states no architecture and still states its slice
# of the count. If gguf-py ever writes the KV block into every shard, this fails
# and the case below stops proving anything.
assert gguf_header.header_facts(shard2) == {"params": 65}, gguf_header.header_facts(shard2)
os.environ["HF_HUB_CACHE"] = str(cache)

# 40-provision-models.py reads its inputs from module constants, so the test
# points those at a temp tree and drives build_facts() directly: the artifact,
# not the download, is what this case is about.
spec = importlib.util.spec_from_file_location(
    "provision", unit / "40-provision-models.py"
)
provision = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provision)
entries = tmp / "07-model-entries.json"
entries.write_text(json.dumps({"models": [
    {"hf-repo": "acme/tiny-GGUF:BF16", "model": "IQ2_XXS/tiny-BF16-00001-of-00002.gguf"},
]}))
provision.ENTRIES = entries
# The shard group is resolved against the COMMITTED MANIFEST, not the cache: an
# absent trailing shard is a published-under-another-name it can prove, and any
# other miss is a host state the download already reports.
manifests = tmp / "manifests"
provision.MANIFESTS = manifests


def write_manifest(repo, paths):
    path = manifests / (repo.replace("/", "--") + ".json")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"repo": repo, "files": [{"path": p} for p in paths]}))


write_manifest("acme/tiny-GGUF", [
    "IQ2_XXS/tiny-BF16-00001-of-00002.gguf",
    "IQ2_XXS/tiny-BF16-00002-of-00002.gguf",
])

facts, missing = provision.build_facts()
print("facts", facts, "missing", missing)
assert missing == [], missing
assert facts["acme/tiny-GGUF"]["params"] == 1565, facts
assert facts["acme/tiny-GGUF"]["arch"] == "llama"
assert facts["acme/tiny-GGUF"]["ctx-native"] == 4096, facts

# A missing shard leaves the count out and is REPORTED: a short number would be
# indistinguishable from a smaller model downstream.
(split_dir / "tiny-BF16-00002-of-00002.gguf").unlink()
facts, missing = provision.build_facts()
print("missing-shard", facts, "missing", missing)
assert facts["acme/tiny-GGUF"] == {"arch": "llama", "ctx-native": 4096}, facts
assert missing == [("acme/tiny-GGUF", "IQ2_XXS/tiny-BF16-00002-of-00002.gguf")], missing
# Shard 1 gone is the other half: no shard states the metadata, so the file
# leaves the artifact instead of being recorded with a guessed architecture.
# (Shard 2 is still gone from the case above, and both are reported.)
shard1.unlink()
facts, missing = provision.build_facts()
print("missing-first-shard", facts, "missing", missing)
assert facts == {}, facts
assert missing == [
    ("acme/tiny-GGUF", "IQ2_XXS/tiny-BF16-00001-of-00002.gguf"),
    ("acme/tiny-GGUF", "IQ2_XXS/tiny-BF16-00002-of-00002.gguf"),
], missing

# --- the served group -------------------------------------------------------
# A small-first-shard split (llama.cpp's --small-first-shard, which the DeepSeek
# Coder ships) states the model's metadata in a shard that holds NO tensor. The
# count is the other shards', and the empty one is a 0, never a missing count.
small_dir = cache / "models--acme--small-GGUF" / "snapshots" / "deadbeef"
write_split_gguf(
    small_dir / "small-BF16.gguf",
    [
        ("blk.0.attn_q.weight", (100, 10)),
        ("blk.0.attn_k.weight", (10, 50)),
        ("blk.0.norm.weight", (8, 8)),
        ("output_norm.weight", (1,)),
    ],
    split_max_tensors=2,
    small_first_shard=True,
)
small_shards = sorted(p.name for p in small_dir.iterdir())
print("small-first-shard files", small_shards)
assert small_shards == [
    "small-BF16-00001-of-00003.gguf",
    "small-BF16-00002-of-00003.gguf",
    "small-BF16-00003-of-00003.gguf",
], small_shards
# The premise, pinned: the metadata shard carries no tensor at all.
assert gguf_header.header_facts(small_dir / "small-BF16-00001-of-00003.gguf") == {
    "arch": "llama",
    "ctx-native": 4096,
}, gguf_header.header_facts(small_dir / "small-BF16-00001-of-00003.gguf")
write_manifest("acme/small-GGUF", list(small_shards))
entries.write_text(json.dumps({"models": [
    {"hf-repo": "acme/small-GGUF:BF16", "model": "small-BF16-00001-of-00003.gguf"},
]}))
facts, missing = provision.build_facts()
print("small-first-shard", facts, "missing", missing)
assert missing == [], missing
assert facts["acme/small-GGUF"] == {
    "arch": "llama",
    "ctx-native": 4096,
    "params": 1565,
}, facts

# A trailing shard published under another name (the DeepSeek Coder's Engram
# table, whose own header says "Shard 6 of 6") is served, not missing — and it is
# a lookup table read from storage, so the count is the weight shards'.
engram_dir = cache / "models--acme--engram-GGUF" / "snapshots" / "deadbeef"
write_gguf(engram_dir / "coder-BF16-00001-of-00002.gguf", [
    ("blk.0.attn_q.weight", (100, 10)),
    ("blk.0.attn_k.weight", (10, 50)),
])
engram_path = engram_dir / "coder-Engram-IQ4_NL.gguf"
write_gguf(engram_path, [("per_layer_token_embd.weight", (256, 30))], name="engram tables")
write_manifest("acme/engram-GGUF", [
    "coder-BF16-00001-of-00002.gguf",
    "coder-Engram-IQ4_NL.gguf",
])
entries.write_text(json.dumps({"models": [
    {"hf-repo": "acme/engram-GGUF:BF16", "model": "coder-BF16-00001-of-00002.gguf"},
]}))
facts, missing = provision.build_facts()
print("engram substitute", facts, "missing", missing)
assert missing == [], missing
assert facts["acme/engram-GGUF"] == {
    "arch": "llama",
    "ctx-native": 4096,
    "params": 1500,
}, facts

# The substitution needs the manifest to PROVE it: with no Engram GGUF published,
# a trailing shard that is simply gone is reported as before.
write_manifest("acme/engram-GGUF", ["coder-BF16-00001-of-00002.gguf"])
facts, missing = provision.build_facts()
print("no substitute published", facts, "missing", missing)
assert facts["acme/engram-GGUF"] == {"arch": "llama", "ctx-native": 4096}, facts
assert missing == [("acme/engram-GGUF", "coder-BF16-00002-of-00002.gguf")], missing

# The Qwen4 GSQ-RCO shape: the repo publishes the table in TWO builds, and either
# one is the shard. WHICH build serves is lib/curation.mjs's ranking; this side
# only has to keep counting the weight shards.
two_dir = cache / "models--acme--two-table-GGUF" / "snapshots" / "deadbeef"
write_gguf(two_dir / "q-BF16-00001-of-00002.gguf", [("blk.0.attn_q.weight", (100, 10))])
for table in ("BF16", "Q8_0"):
    write_gguf(
        two_dir / "ngram" / f"q-BF16-ngram-{table}.gguf",
        [("per_layer_token_embd.weight", (256, 30))],
    )
write_manifest("acme/two-table-GGUF", [
    "q-BF16-00001-of-00002.gguf",
    "ngram/q-BF16-ngram-Q8_0.gguf",
    "ngram/q-BF16-ngram-BF16.gguf",
])
entries.write_text(json.dumps({"models": [
    {"hf-repo": "acme/two-table-GGUF:BF16", "model": "q-BF16-00001-of-00002.gguf"},
]}))
facts, missing = provision.build_facts()
print("two tables published", facts, "missing", missing)
assert missing == [], missing
assert facts["acme/two-table-GGUF"] == {"arch": "llama", "ctx-native": 4096, "params": 1000}, facts

# --- the Hub block kept in the manifest -------------------------------------


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, unit / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fetch = load("fetch_manifests", "10-fetch-hf-manifests.py")


class Info:
    def __init__(self, gguf):
        self.gguf = gguf


# Only the three fields the count reads are committed: the block also carries a
# chat template, which is the Hub's render of a header this tree reads itself.
kept = fetch.hub_gguf(Info({
    "total": 27320697856,
    "totalFileSize": 8843953536,
    "architecture": "qwen35",
    "chat_template": "{%- set x = 1 %}",
}))
print("hub gguf", kept)
assert kept == {
    "total": 27320697856,
    "totalFileSize": 8843953536,
    "architecture": "qwen35",
}, kept
# No block at all, and a block without the size that vouches for the count: both
# are recorded as nothing rather than as a number nothing can check.
assert fetch.hub_gguf(Info(None)) == {}
assert fetch.hub_gguf(Info({"total": 1})) == {}
print("ok")
PY
)
