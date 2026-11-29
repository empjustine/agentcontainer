"""lib/gguf_header.py — read a GGUF header, and locate the cached copy of one file.

Shared by the two tools that must agree on where a served file lives and what its
header says: 40-provision-models.py records the facts from the provisioned bytes,
and gguf_context_length.py previews a model before a promotion (docs/d254). One
reader, because the header scalars are the input to a committed artifact
(docs/d197) and a second copy of the offsets would be a second answer.

Two rules live here:
  - the cached-file probe reads the refs/main revision first — the one
    40-provision-models.py pins, so a healthy cache always resolves there — then
    every snapshot dir sorted, the same order 80-generate-config.mjs bakes in, so
    both sides observe ONE revision.
  - ScalarsOnlyReader walks the field table without materializing tensors or array
    payloads (its docstring says why), so an artifact carrying a quant newer than
    the PyPI enum cannot fail a read that wants no weight.
"""
import os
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
    """

    def _build_tensors(self, start_offs, fields):
        self.tensors = []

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


def read_header(path):
    """The three header scalars both modes report."""
    reader = ScalarsOnlyReader(path)

    def scalar(key):
        field = reader.fields.get(key)
        return field.contents() if field else None

    arch = scalar("general.architecture")
    ctx_key = f"{arch}.context_length"
    return arch, scalar("general.name"), scalar(ctx_key) if arch else None


def cache_root():
    if os.environ.get('HF_HUB_CACHE'):
        return os.environ['HF_HUB_CACHE']
    home = os.environ.get('HF_HOME') or os.path.join(
        os.environ.get('XDG_CACHE_HOME', os.path.expanduser('~/.cache')), 'huggingface')
    return os.path.join(home, 'hub')


def cached_file(repo, filename):
    """The cached copy of one served file: refs/main first (the revision
    40-provision-models.py pins), then every snapshot dir sorted — the same order
    80-generate-config.mjs bakes paths in, so both sides observe one revision."""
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
    arch, _name, ctx = read_header(path)
    return {'arch': str(arch), 'ctx-native': int(ctx)} if ctx else None
