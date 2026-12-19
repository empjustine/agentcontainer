"""lib/gguf_header.py — read a GGUF header, and locate the cached copy of one file.

Shared by the two tools that must agree on where a served file lives and what its
header says: 40-provision-models.py records the facts from the provisioned bytes,
and gguf_context_length.py previews a model before a promotion (docs/d254). One
reader, because the header scalars are the input to a committed artifact
(docs/d197) and a second copy of the offsets would be a second answer.

Two rules live here:
  - the cached-file probe reads the refs/main revision first — the one
    40-provision-models.py pins, so a healthy cache always resolves there — then
    every snapshot dir sorted, the same order 80-generate-config.py bakes in, so
    both sides observe ONE revision.
  - ScalarsOnlyReader walks the field table without materializing tensors or array
    payloads (its docstring says why), so an artifact carrying a quant newer than
    the PyPI enum cannot fail a read that wants no weight. It does sum the
    tensor-info table's dims, the one measurement of a parameter count this tree
    has: shapes need no dtype enum, and the count settles what a file size can
    only estimate (docs/d276).
"""
import os
import re
from pathlib import Path

import numpy as np
from gguf import GGUFReader, GGUFValueType


class ScalarsOnlyReader(GGUFReader):
    """Walk a header's field table without materializing what sits behind it.

    GGUFReader's constructor builds two things this script cannot use. Every
    tensor: each tensor-info dtype goes through GGMLQuantizationType, so an
    artifact carrying a quant newer than the PyPI enum knows (np.uint32(42) is
    Q2_0, past its Q1_0) fails a read that wants no weight. And every array
    payload: tokenizer vocab/merges and the engram maps are walked element by
    element, 5.3 s of the 5.4 s a multi-GB header takes to open.

    Both are skipped by advancing the same byte offsets, so the package keeps
    doing the field parsing. An array field keeps its place in `fields` with
    the span walked and no parts, so its contents() is None -- the values are
    not read, only the header scalars are
    (llm-local-inference/gguf-model-tooling.md).

    The tensor table is walked for its SHAPES, never its dtypes: the parameter
    count is the sum of the dims' products, which is the one header fact that is
    a measurement rather than an estimate (docs/d276).
    """

    def _build_tensors(self, start_offs, fields):
        # The parameter count is the one thing this reader wants from the table:
        # a tensor's element count is the product of its dims, and dims are read
        # before any dtype is mapped. Skipping GGMLQuantizationType is what keeps
        # a quant newer than the PyPI enum readable here (docs/d197's constraint
        # is the header scalars, and the count is the same kind of fact).
        self.tensors = []
        self.parameter_count = 0
        for field in fields:
            _name_len, _name_data, _n_dims, dims, _raw_dtype, _offset = field.parts
            self.parameter_count += int(np.prod(dims))

    def _get_field_parts(self, orig_offs, raw_type):
        if GGUFValueType(raw_type) != GGUFValueType.ARRAY:
            return super()._get_field_parts(orig_offs, raw_type)
        # An ARRAY is a uint32 element type, a uint64 count, then the payload.
        elem_type = GGUFValueType(self._get(orig_offs, np.uint32)[0])
        count = int(self._get(orig_offs + 4, np.uint64)[0])
        elem_np = self.gguf_scalar_to_np.get(elem_type)
        if elem_np is not None:
            return 12 + count * np.dtype(elem_np).itemsize, [], [], []
        if elem_type == GGUFValueType.STRING:
            # Length-prefixed, so the count alone does not give the span: the
            # lengths are still walked, the string bodies are not.
            offs = orig_offs + 12
            for _ in range(count):
                offs += 8 + int(self._get(offs, np.uint64)[0])
            return offs - orig_offs, [], [], []
        return super()._get_field_parts(orig_offs, raw_type)


def header(path):
    """Every fact one open of a header yields: the scalars the two modes report,
    and the parameter count the size estimate reads."""
    reader = ScalarsOnlyReader(path)

    def scalar(key):
        field = reader.fields.get(key)
        return field.contents() if field else None

    arch = scalar("general.architecture")
    ctx_key = f"{arch}.context_length"
    return {
        "arch": arch,
        "name": scalar("general.name"),
        "ctx-native": scalar(ctx_key) if arch else None,
        "params": reader.parameter_count,
    }


def read_header(path):
    """The three header scalars gguf_context_length.py prints."""
    facts = header(path)
    return facts["arch"], facts["name"], facts["ctx-native"]


# The split-GGUF tail ("...-00002-of-00003.gguf"). The same rule lives in
# lib/model_entries.py (GGUF_SHARD_RE/all_shards) and 10-fetch-hf-manifests.py
# (SPLIT_RE); the consumers keep the same suffix rule.
SHARD_RE = re.compile(r"-(\d{5})-of-(\d{5})\.gguf$")


def shard_group(filename):
    """Every shard of one split model, in serving order, at the SAME path.

    A model's parameter count is the sum over its group: llama.cpp splits by
    tensor, so shard 1 alone holds a slice of the weights and a count read from
    it would size the whole model at that slice.

    The directory travels with the names: an entry's `model` is repo-relative and
    several releases file their splits under the quant's own dir
    ("IQ2_XXS/<model>-00001-of-00006.gguf"), so a basename-shaped group would
    probe the cache at a path nothing occupies and report every shard missing.
    """
    directory, base = os.path.split(filename)
    m = SHARD_RE.search(base)
    if m is None:
        return [filename]
    head = base[: m.start()]
    width = len(m.group(1))
    return [
        os.path.join(directory, f"{head}-{str(i + 1).zfill(width)}-of-{m.group(2)}.gguf")
        for i in range(int(m.group(2)))
    ]


def cache_root():
    if os.environ.get('HF_HUB_CACHE'):
        return os.environ['HF_HUB_CACHE']
    home = os.environ.get('HF_HOME') or os.path.join(
        os.environ.get('XDG_CACHE_HOME', os.path.expanduser('~/.cache')), 'huggingface')
    return os.path.join(home, 'hub')


def cached_file(repo, filename):
    """The cached copy of one served file: refs/main first (the revision
    40-provision-models.py pins), then every snapshot dir sorted — the same order
    80-generate-config.py bakes paths in, so both sides observe one revision."""
    d = os.path.join(cache_root(), 'models--' + repo.replace('/', '--'))
    cands = []
    ref = os.path.join(d, 'refs', 'main')
    try:
        # The read's own ENOENT answers "no ref yet": a test in front of it would
        # report an unreadable ref as an absent one (docs/d228).
        sha = Path(ref).read_text().strip()
    except FileNotFoundError:
        sha = ''
    if sha:
        cands.append(sha)
    snap = os.path.join(d, 'snapshots')
    if os.path.isdir(snap):
        cands.extend(sorted(os.listdir(snap)))
    for sha in cands:
        p = os.path.join(snap, sha, filename)
        if os.path.exists(p):
            return p
    return None


def header_facts(path):
    """What one open of a header states: arch and context when THIS shard carries
    them, and the parameter count its tensor table holds, always.

    A split's later shards are DATA-ONLY: llama.cpp writes the model's KV block
    into shard 1 and leaves the rest with split.no/split.count and their own
    tensor table (gguf-py's GGUFWriter.add_shard_kv_data is the same rule), so an
    absent arch here means "not the shard that states them", never "not there".
    Only the caller's own failed cache lookup yields None; a file that is not a
    GGUF raises from GGUFReader's magic check. The later shard still holds its
    slice of the weights, so its shapes count toward the model's total.
    """
    facts = header(path)
    out = {}
    ctx = facts["ctx-native"]
    if facts["arch"] and ctx:
        out["arch"] = str(facts["arch"])
        out["ctx-native"] = int(ctx)
    # A header with no tensors is not weights; a missing key reads as "no count"
    # and sends the caller to its estimate rather than to a zero (docs/d170).
    if facts["params"] > 0:
        out["params"] = int(facts["params"])
    return out
