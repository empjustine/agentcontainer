"""The entry rules the numbered tools must agree on: quant-display thresholds,
projector and shard resolution, defaults an entry omits, and the context facts.
20-propose-entries.py reads them, 30-curate.py writes the provisioning plan,
and 80-generate-config.py resolves the same files for the layer it renders.

Nothing here reads the host or the Hub: the inputs are 07-model-entries.json,
the committed repo manifests under lib/hf-manifests/ and lib/gguf-facts.json,
so curation runs on a prep box with no GPU and no model cache (docs/d254).
"""

import json
import math
import re
from pathlib import Path

import log
from model_entries import (
    FULL_PRECISION_BYTES_PER_PARAM,
    FULL_PRECISION_NAME_RE,
    GGUF_SHARD_RE,
    QUANT_TOKEN_RE,
    all_shards,
    full_precision_tag,
    main_gguf_sizes,
    quant_bits_per_weight,
)

# Implicit entry defaults: keys an entry may omit because the generator owns
# them. Both cache types default to llama.cpp's f16; docs/d206 and d292 own the
# one measured key-cache exception.
DEFAULTS = {
    "cache-type-k": "f16",
    "cache-type-v": "f16",
    "parallel": 1,
}

DEFAULT_SPEC_TYPE = "draft-mtp"
IMAGE_TOKENS_DEFAULT = 1024

# The card every size rule is measured against: the fleet's serving GPU, a
# 16 GiB-class board (docs/d199).
FLEET_VRAM_GIB = 16


def weights_vram_share(params_b):
    """Estimated share of the fleet card (1 = the whole card)."""
    return params_b / FLEET_VRAM_GIB


def bytes_vram_share(byte_count):
    """Share of the card a GGUF of these bytes claims once loaded."""
    return byte_count / 1e9 / FLEET_VRAM_GIB


SMALL_MODEL_VRAM_SHARE = 0.25

# Projector quant preference, best first (docs/d197).
MMPROJ_QUANT_PRIORITY = ["bf16", "f16", "f32", "q8_0"]


def mmproj_rank(path):
    match = re.search(r"mmproj-(.+)\.gguf$", path, re.IGNORECASE)
    quant = match.group(1).lower() if match else ""
    try:
        return MMPROJ_QUANT_PRIORITY.index(quant)
    except ValueError:
        return len(MMPROJ_QUANT_PRIORITY)


def _path_collation_key(value):
    """Approximate the JS localeCompare ordering used for tie-breaks: primary
    order is case-folded, with lowercase before uppercase on an equal fold."""
    return (value.casefold(), value.swapcase())


def repo_mmproj(manifests, lib_dir, repo):
    """The projector a repo should serve, straight from its committed
    manifest — the one home of vision capability (docs/d197)."""
    candidates = [
        entry["path"]
        for entry in repo_manifest(manifests, lib_dir, repo)["files"]
        if re.search(r"(^|/)mmproj-.*\.gguf$", entry["path"], re.IGNORECASE)
    ]
    if not candidates:
        return None
    candidates.sort(key=lambda path: (mmproj_rank(path), _path_collation_key(path)))
    return candidates[0]


def index_image_tokens(entries):
    """Index the image-token budget declared anywhere in this repo."""
    image_tokens = {}
    for entry in entries:
        repo = entry["hf-repo"].split(":")[0]
        minimum = entry.get("image-min-tokens")
        maximum = entry.get("image-max-tokens")
        if not isinstance(minimum, (int, float)) or isinstance(minimum, bool):
            continue
        if not isinstance(maximum, (int, float)) or isinstance(maximum, bool):
            continue
        seen = image_tokens.get(repo)
        if seen is not None and (seen["min"] != minimum or seen["max"] != maximum):
            log.warn(
                "repo declares two image-token budgets — keeping the first",
                repo=repo,
                kept=seen,
                ignored={"min": minimum, "max": maximum},
            )
            continue
        image_tokens[repo] = {"min": minimum, "max": maximum}
    return image_tokens


TABLE_QUANT_PRIORITY = ["bf16", "f16", "f32", "q8_0"]
TABLE_RE = re.compile(r"(?:engram|n-?gram)[-_](.+)\.gguf$", re.IGNORECASE)


def _published_table_tag(path):
    base = path.split("/")[-1] if "/" in path else path
    match = TABLE_RE.search(base)
    return (match.group(1) if match else "").lower()


def _table_rank(tag):
    try:
        return TABLE_QUANT_PRIORITY.index(tag)
    except ValueError:
        return len(TABLE_QUANT_PRIORITY)


def entry_shards(m, manifests, lib_dir):
    """The shard paths an entry actually serves, with the one missing trailing
    shard resolved from the repo's published lookup table (docs/d197, d276)."""
    repo = m["hf-repo"].split(":")[0]
    shipped = [entry["path"] for entry in repo_manifest(manifests, lib_dir, repo)["files"]]
    declared = all_shards(m["model"])
    if len(declared) < 2:
        return declared
    present = set(shipped)
    missing = [path for path in declared if path not in present]
    if not missing:
        return declared
    last = declared[-1]
    if len(missing) != 1 or missing[0] != last:
        raise RuntimeError(
            f"model {m['hf-repo']} is missing shards {','.join(missing)} from its committed "
            "hf-manifest — the lookup-table fallback replaces one trailing shard only"
        )
    tables = sorted(
        (path for path in shipped if _published_table_tag(path) != ""),
        key=lambda path: (_table_rank(_published_table_tag(path)), _path_collation_key(path)),
    )
    if not tables:
        raise RuntimeError(
            f"model {m['hf-repo']} needs an Engram or n-gram GGUF in its hf-manifest "
            f"to replace missing shard {last}"
        )
    return [*declared[:-1], tables[0]]


def resolve_entry_files(m, manifests, lib_dir, image_tokens):
    """Validate an entry against its committed manifest, then fill what the
    manifest proves: projector, image-token budget, and defaults."""
    repo = m["hf-repo"].split(":")[0]
    shipped = {
        entry["path"]
        for entry in repo_manifest(manifests, lib_dir, repo)["files"]
    }
    declared = entry_shards(m, manifests, lib_dir)
    expected = all_shards(m["model"])
    if declared[-1] != expected[-1]:
        log.warn(
            "missing trailing shard replaced by the repo's lookup table",
            repo=repo,
            missing=expected[-1],
            table=declared[-1],
        )
    if m.get("mmproj"):
        declared.append(m["mmproj"])
    if m.get("model-draft"):
        declared.append(m["model-draft"])
    for file in declared:
        if file not in shipped:
            raise RuntimeError(
                f"model {m['hf-repo']} declares {file}, which its committed hf-manifest "
                "does not carry (re-run 10-fetch-hf-manifests.py, then fix the model entry)"
            )

    preferred = repo_mmproj(manifests, lib_dir, repo)
    if m.get("mmproj") and preferred is not None and m["mmproj"] != preferred:
        log.warn(
            "projector is not this repo's BF16 pick — valid override, kept",
            repo=repo,
            declared=m["mmproj"],
            preferred=preferred,
        )
    projector = m.get("mmproj") if m.get("mmproj") is not None else preferred
    if projector:
        m["mmproj"] = projector
        tokens = image_tokens.get(repo)
        if m.get("image-min-tokens") is None:
            m["image-min-tokens"] = tokens["min"] if tokens else IMAGE_TOKENS_DEFAULT
        if m.get("image-max-tokens") is None:
            m["image-max-tokens"] = tokens["max"] if tokens else IMAGE_TOKENS_DEFAULT
    else:
        m.pop("mmproj", None)


FULL_PRECISION_MAX_VRAM_SHARE = 0.5
CHEAP_QUANT_DROP_MAX = 3
CHEAP_QUANT_KEEP_MIN = 3
CTX_CAP = 262_144
KV_BOUND_WEIGHT_SHARE = 0.5
KV_BOUND_CTX = 128_000
CTX_FALLBACK = 65_536


def load_gguf_facts(lib_dir):
    """lib/gguf-facts.json — header facts read once from provisioned bytes."""
    return json.loads((Path(lib_dir) / "gguf-facts.json").read_text(encoding="utf-8"))


def facts_ctx_native(gguf_facts, m):
    """This entry's file's header context_length, or None."""
    fact = gguf_facts.get(m["hf-repo"].split(":")[0])
    per_file = fact
    if isinstance(fact, dict) and isinstance(fact.get("files"), dict):
        per_file = fact["files"].get(m["model"], fact)
    value = per_file.get("ctx-native") if isinstance(per_file, dict) else None
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def repo_manifest(manifests, lib_dir, repo):
    """The committed hf-manifest for one repo, cached for the run."""
    cached = manifests.get(repo)
    if cached is not None:
        return cached
    manifest_path = Path(lib_dir) / "hf-manifests" / f"{repo.replace('/', '--', 1)}.json"
    try:
        parsed = json.loads(manifest_path.read_text(encoding="utf-8"))
    except OSError as err:
        raise RuntimeError(
            f"generation needs the committed hf-manifest for {repo} ({manifest_path}): {err}"
        ) from err
    manifest = {
        "commit": parsed.get("commit") if isinstance(parsed.get("commit"), str) else None,
        "files": parsed["files"],
    }
    if "gguf" in parsed:
        manifest["gguf"] = parsed["gguf"]
    manifests[repo] = manifest
    return manifest


def repo_gguf_sizes(manifests, lib_dir, repo):
    return main_gguf_sizes(repo_manifest(manifests, lib_dir, repo)["files"])


def served_weight_bytes(m, manifests, lib_dir):
    """Bytes one row's served weights claim on the card."""
    sizes = repo_gguf_sizes(manifests, lib_dir, m["hf-repo"].split(":")[0])
    total = 0
    for file in entry_shards(m, manifests, lib_dir):
        total += sizes.get(GGUF_SHARD_RE.sub(".gguf", file), 0)
    return total


PARAMS_OUTLIER_TOLERANCE = 0.2


def _tabulated_weight(spread):
    return 1 / (1 + 10 * spread)


def _quant_witnesses(sizes):
    witnesses = []
    for key, byte_count in sizes.items():
        rate = quant_bits_per_weight(key)
        if rate is None:
            continue
        witnesses.append(
            {
                "label": key,
                "paramsB": (byte_count * 8) / rate["bpw"] / 1e9,
                "weight": 1 if rate["spelled"] else _tabulated_weight(rate["spread"]),
                "noise": rate["spread"],
            }
        )
    return witnesses


def _full_precision_witness(sizes):
    largest = max(sizes.values(), default=0)
    for key, byte_count in sizes.items():
        if byte_count != largest:
            continue
        tag = full_precision_tag(key)
        bytes_per_param = FULL_PRECISION_BYTES_PER_PARAM.get(tag) if tag else None
        if bytes_per_param is not None:
            return {
                "label": key,
                "paramsB": byte_count / bytes_per_param / 1e9,
                "weight": 1,
                "noise": 0,
            }
        name = key.split("/")[-1] if "/" in key else key
        base = re.sub(r"\.gguf$", "", name, flags=re.IGNORECASE)
        if FULL_PRECISION_NAME_RE.search(base):
            continue
        if re.search(r"[.-](UD-|IQ[1-4]_|Q[2-8]_|TQ[1-2]_|NVFP4|MXFP4|FP8)", base, re.IGNORECASE):
            continue
        if list(QUANT_TOKEN_RE.finditer(name)):
            continue
        return {
            "label": key,
            "paramsB": byte_count / 2 / 1e9,
            "weight": 0.15,
            "noise": 0.2,
        }
    return None


def _hub_witness(gguf, sizes):
    total = gguf.get("total") if isinstance(gguf, dict) else None
    file_size = gguf.get("totalFileSize") if isinstance(gguf, dict) else None
    if not isinstance(total, (int, float)) or isinstance(total, bool):
        return None
    if not isinstance(file_size, (int, float)) or isinstance(file_size, bool):
        return None
    if not any(byte_count == file_size for byte_count in sizes.values()):
        return None
    return {
        "label": "hub.gguf.total",
        "paramsB": total / 1e9,
        "weight": 0.6,
        "noise": 0.05,
    }


def _median_of(witnesses):
    values = sorted(witness["paramsB"] for witness in witnesses)
    middle = len(values) // 2
    if len(values) % 2 == 0:
        return (values[middle - 1] + values[middle]) / 2
    return values[middle]


def _weighted_mean(witnesses):
    weight = sum(witness["weight"] for witness in witnesses)
    total = sum(witness["paramsB"] * witness["weight"] for witness in witnesses)
    return 0 if weight == 0 else total / weight


def _spread_around(witnesses, around):
    if not witnesses:
        return None
    return max(abs(witness["paramsB"] / around - 1) for witness in witnesses)


def repo_params_estimate(manifests, lib_dir, repo, facts):
    """A repo's parameter count from the best evidence it leaves behind."""
    manifest = repo_manifest(manifests, lib_dir, repo)
    sizes = main_gguf_sizes(manifest["files"])
    witnesses = [
        witness
        for witness in (
            *_quant_witnesses(sizes),
            _full_precision_witness(sizes),
            _hub_witness(manifest.get("gguf"), sizes),
        )
        if witness is not None
    ]
    measured = facts_params(facts, repo)
    if measured is not None:
        return {
            "paramsB": measured,
            "source": "measured",
            "spread": _spread_around(witnesses, measured),
            "excluded": [],
        }
    if not witnesses:
        return {"paramsB": None, "source": None, "spread": None, "excluded": []}
    pooled = _median_of(witnesses)
    survivors = [
        witness
        for witness in witnesses
        if abs(witness["paramsB"] / pooled - 1) <= PARAMS_OUTLIER_TOLERANCE + witness["noise"]
    ]
    survivor_ids = {id(witness) for witness in survivors}
    survivors_keep_hub = any(witness["label"].startswith("hub.") for witness in survivors)
    survivors_keep_quant = any(not witness["label"].startswith("hub.") for witness in survivors)
    params_b = _weighted_mean(survivors)
    return {
        "paramsB": params_b,
        "source": "mixed" if survivors_keep_hub and survivors_keep_quant else "ladder",
        "spread": _spread_around(survivors, params_b),
        "excluded": [
            witness["label"] for witness in witnesses if id(witness) not in survivor_ids
        ],
    }


def facts_params(gguf_facts, repo):
    """The parameter count measured from served files' headers, or None."""
    fact = gguf_facts.get(repo)
    candidates = [fact]
    if isinstance(fact, dict) and isinstance(fact.get("files"), dict):
        candidates.extend(fact["files"].values())
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        value = candidate.get("params")
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return value / 1e9
    return None


def _js_round(value):
    """JavaScript Math.round for non-negative sizing values used in log fields."""
    return math.floor(value + 0.5)


def entry_full_precision_tag(entry):
    """The full-precision tag an entry serves, from its file else its label."""
    label = entry["hf-repo"].split(":")[1] if ":" in entry["hf-repo"] else None
    return full_precision_tag(entry["model"]) or (
        full_precision_tag(label) if label else None
    )


def prune_quant_display(entries, context, options=None):
    """The two quant-display rules, measured as shares of the fleet card
    (docs/d199, d200, d202), plus the parameter count evidence (docs/d276)."""
    manifests = context["manifests"]
    lib_dir = context["lib_dir"]
    facts = context["facts"]
    quiet = bool(options and options.get("quiet"))
    note = (lambda *args, **kwargs: None) if quiet else log.info

    by_repo = {}
    for entry in entries:
        repo = entry["hf-repo"].split(":")[0]
        by_repo.setdefault(repo, []).append(entry)
    keep_ids = {id(entry) for entry in entries}
    for repo, group in by_repo.items():
        sizes = repo_gguf_sizes(manifests, lib_dir, repo)

        def entry_bytes(entry, sizes=sizes):
            return sizes.get(GGUF_SHARD_RE.sub(".gguf", entry["model"]))

        too_big = [
            entry
            for entry in group
            if entry_full_precision_tag(entry) is not None
            and entry_bytes(entry) is not None
            and bytes_vram_share(entry_bytes(entry)) > FULL_PRECISION_MAX_VRAM_SHARE
        ]
        if len(too_big) == len(group):
            ordered = sorted(
                too_big,
                key=lambda entry: entry_bytes(entry)
                if entry_bytes(entry) is not None
                else float("inf"),
            )
            hide = ordered[1:]
        else:
            hide = too_big
        if len(hide) != len(too_big):
            kept = next(
                (entry for entry in group if id(entry) not in {id(item) for item in hide}),
                None,
            )
            note(
                "quant-display: repo publishes nothing but full precision — keeping its smallest entry",
                repo=repo,
                kept=kept.get("hf-repo") if kept else None,
            )
        for entry in hide:
            byte_count = entry_bytes(entry) or 0
            keep_ids.discard(id(entry))
            note(
                "quant-display: full-precision variant hidden (large model)",
                repo=repo,
                quant=entry["hf-repo"].split(":")[1] if ":" in entry["hf-repo"] else None,
                sizeGB=_js_round(byte_count / 1e8) / 10,
                cardShare=_js_round(bytes_vram_share(byte_count) * 100) / 100,
            )

        estimate = repo_params_estimate(manifests, lib_dir, repo, facts)
        if estimate["paramsB"] is None:
            note(
                "cheap-quant pruning skipped — no measurement and no quant rate for this repo",
                repo=repo,
            )
            continue
        params_b = estimate["paramsB"]
        round_b = _js_round(params_b * 10) / 10
        if weights_vram_share(params_b) < SMALL_MODEL_VRAM_SHARE:
            by_size = sorted(
                ((entry, entry_bytes(entry)) for entry in group),
                key=lambda pair: pair[1] if pair[1] is not None else float("inf"),
            )
            drop_count = min(
                CHEAP_QUANT_DROP_MAX,
                max(0, len(by_size) - CHEAP_QUANT_KEEP_MIN),
            )
            for entry, _size in by_size[:drop_count]:
                keep_ids.discard(id(entry))
                note(
                    "quant-display: cheap quant dropped (small model)",
                    repo=repo,
                    quant=entry["hf-repo"].split(":")[1] if ":" in entry["hf-repo"] else None,
                    paramsB=round_b,
                    paramsSource=estimate["source"],
                    paramsSpread=(
                        None
                        if estimate["spread"] is None
                        else _js_round(estimate["spread"] * 100) / 100
                    ),
                )
    return [entry for entry in entries if id(entry) in keep_ids]
