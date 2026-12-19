"""The GGUF facts the curation tools must agree on: shard expansion, the
de-sharded main-GGUF view of a repo manifest, quant rates and the
full-precision tag. Nothing here reads the host or the Hub: these are pure
functions over a committed repo manifest and filenames.
"""

import re

GGUF_SHARD_RE = re.compile(r"-\d{5}-of-\d{5}\.gguf$")

# Order matters: "bf16" precedes "f16", since "…BF16" also ends with "f16".
FULL_PRECISION_BYTES_PER_PARAM = {"f32": 4, "bf16": 2, "f16": 2}
FULL_PRECISION_NAME_RE = re.compile("|".join(FULL_PRECISION_BYTES_PER_PARAM), re.IGNORECASE)

# The quant token a filename ends with, at a token boundary — the shapes the
# entries file's labels and the publishers' own names use (Q4_K_M, UD-Q2_K_XL,
# IQ1_M, MXFP4_MOE, IQ2_S-2.56bpw). Last match wins: gemma-4-31B-it-UD-Q2_K_XL
# must not label itself "Q2_K_XL" or "31B".
QUANT_TOKEN_RE = re.compile(
    r"(?:^|[-.])((?:UD-)?(?:IQ\d[A-Z0-9_]*|Q\d[A-Z0-9_]*|TQ\d[A-Z0-9_]*|"
    r"MXFP4[A-Z0-9_]*|NVFP4[A-Z0-9_]*|BF16|F16|F32|FP8)"
    r"(?:-\d+(?:\.\d+)?bpw)?)\.[Gg][Gg][Uu][Ff]$"
)

# The bits per weight every quant tag's files actually came out at, with the
# spread the fleet's own repos showed for it — tag: (bits, spread). Measured,
# not copied from llama.cpp; docs/d276 owns the derivation. A tag the table
# does not know contributes nothing.
QUANT_BITS_PER_WEIGHT = {
    "Q1_0": (1.32, 0),
    "IQ1_S": (1.78, 0),
    "IQ1_M": (1.95, 0),
    "IQ2_XXS": (2.24, 0),
    "IQ2_XS": (2.46, 0),
    "IQ2_S": (2.51, 0),
    "IQ2_M": (2.86, 0.2),
    "IQ3_XXS": (3.49, 0.11),
    "IQ3_XS": (3.82, 0.02),
    "IQ3_S": (3.56, 0),
    "IQ3_M": (3.98, 0),
    "IQ4_XS": (4.44, 0.2),
    "IQ4_NL": (4.67, 0.16),
    "Q2_K": (3.03, 0.14),
    "Q2_K_L": (3.07, 0.36),
    "Q3_K_S": (3.67, 0.22),
    "Q3_K_M": (3.9, 0.14),
    "Q3_K_L": (4.39, 0.11),
    "Q3_K_XL": (5.02, 0.2),
    "Q4_0": (4.7, 0.16),
    "Q4_1": (5.13, 0.09),
    "Q4_K_S": (4.71, 0.15),
    "Q4_K_M": (4.96, 0.12),
    "Q4_K_L": (5.62, 0.09),
    "Q4_K_XL": (5.41, 0),
    "Q5_0": (5.55, 0),
    "Q5_K_S": (5.62, 0.04),
    "Q5_K_M": (5.74, 0.04),
    "Q5_K_L": (6.29, 0.06),
    "Q6_K": (6.59, 0.18),
    "Q6_K_L": (7.16, 0.02),
    "Q6_K_XL": (7.37, 0),
    "Q8_0": (8.51, 0.02),
    "Q8_K_XL": (11.33, 0),
    "MXFP4_MOE": (4.89, 0.16),
    "NVFP4": (5.91, 0),
    "UD-IQ1_S": (2.3, 0.66),
    "UD-IQ1_M": (2.43, 0.57),
    "UD-IQ2_S": (2.47, 0),
    "UD-IQ2_XS": (3.31, 0.54),
    "UD-IQ2_XXS": (2.54, 0.49),
    "UD-IQ2_M": (2.83, 0.57),
    "UD-IQ3_XXS": (3.2, 0.36),
    "UD-IQ3_S": (3.37, 0.14),
    "UD-IQ3_M": (4.05, 0),
    "UD-IQ4_XS": (4.09, 0.1),
    "UD-IQ4_NL": (4.12, 0.08),
    "UD-IQ4_NL_XL": (4.5, 0),
    "UD-Q2_0": (3.19, 0),
    "UD-Q2_K_XL": (3.15, 0.54),
    "UD-Q3_K_S": (3.54, 0),
    "UD-Q3_K_M": (3.73, 0.1),
    "UD-Q3_K_XL": (4.01, 0.38),
    "UD-Q4_K_S": (4.73, 0.16),
    "UD-Q4_K_M": (5.04, 0.11),
    "UD-Q4_K_XL": (5.05, 0.2),
    "UD-Q5_K_S": (5.67, 0.09),
    "UD-Q5_K_M": (6.01, 0.22),
    "UD-Q5_K_L": (5.68, 0),
    "UD-Q5_K_XL": (6.03, 0.31),
    "UD-Q6_K": (6.69, 0.14),
    "UD-Q6_K_L": (7.08, 0),
    "UD-Q6_K_M": (6.76, 0),
    "UD-Q6_K_XL": (7.31, 0.16),
    "UD-Q8_K_L": (8.21, 0),
    "UD-Q8_K_XL": (9.16, 0.21),
    "UD-TQ1_0": (2.22, 0),
}


def shard_one(filename):
    """Normalize a (possibly sharded) GGUF filename to its 00001 shard."""
    match = re.search(r"-(\d{5})-of-(\d{5})\.gguf$", filename)
    if match is None:
        return filename
    return f"{filename[:match.start()]}-00001-of-{match.group(2)}.gguf"


def all_shards(filename):
    """Expand a sharded GGUF filename to all of its shards."""
    first = shard_one(filename)
    match = re.search(r"-(\d{5})-of-(\d{5})\.gguf$", first)
    if match is None:
        return [first]
    width = len(match.group(1))
    total = match.group(2)
    base = first[: match.start()]
    return [
        f"{base}-{str(i + 1).zfill(width)}-of-{total}.gguf"
        for i in range(int(total))
    ]


def quant_bits_per_weight(name):
    """The quant tag a name ends with and the bits per weight behind it.

    A bpw the file spells wins over the table; an unknown rate returns None.
    """
    base = GGUF_SHARD_RE.sub(".gguf", name.split("/")[-1] if "/" in name else name)
    matches = list(QUANT_TOKEN_RE.finditer(base))
    if not matches:
        return None
    label = matches[-1].group(1)
    spelled_match = re.search(r"-(\d+(?:\.\d+)?)bpw$", label, re.IGNORECASE)
    spelled = spelled_match.group(1) if spelled_match else None
    tag = re.sub(r"-\d+(?:\.\d+)?bpw$", "", label, flags=re.IGNORECASE)
    if spelled is not None:
        return {"tag": tag, "bpw": float(spelled), "spread": 0, "spelled": True}
    measured = QUANT_BITS_PER_WEIGHT.get(tag)
    if measured is None:
        return None
    return {"tag": tag, "bpw": measured[0], "spread": measured[1], "spelled": False}


def full_precision_tag(name):
    """The full-precision tag the name ends with, or None."""
    base = name.split("/")[-1] if "/" in name else name
    base = GGUF_SHARD_RE.sub("", base)
    base = re.sub(r"\.gguf$", "", base, flags=re.IGNORECASE).lower()
    for tag in FULL_PRECISION_BYTES_PER_PARAM:
        if base.endswith(tag):
            return tag
    return None


def is_sidecar_file(path):
    """A file a repo ships beside its weights: prefixed sidecars (projectors,
    drafters, partial side builds, imatrix) and word sidecars (imatrix,
    Engram/n-gram lookup tables)."""
    if re.search(r"(^|/)(mmproj|mtp|dflash|dspark)-", path, re.IGNORECASE):
        return True
    base = path.split("/")[-1] if "/" in path else path
    return re.search(
        r"(?:^|[^a-z0-9])(?:imatrix|engram|ngram|n-gram)(?:[^a-z0-9]|$)",
        base,
        re.IGNORECASE,
    ) is not None


def main_gguf_sizes(files):
    """The repo manifest's main GGUFs, shard groups summed under the
    de-sharded name; sidecars excluded."""
    sizes = {}
    for entry in files:
        path = entry["path"]
        if not path.endswith(".gguf"):
            continue
        if is_sidecar_file(path):
            continue
        key = GGUF_SHARD_RE.sub(".gguf", path)
        sizes[key] = sizes.get(key, 0) + entry["size"]
    return sizes
