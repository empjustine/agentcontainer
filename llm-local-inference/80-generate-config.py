#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""80-generate-config.py — the renderer: the llama-swap config in config.d/
for LOCAL GGUF inference on THIS host. It bakes each model's container-side
paths and reads what 30-curate.py decided to serve, so a row the display rules
hid cannot reappear and a row provisioning never fetched cannot be served.

Layers emitted (docs/d232's merge rules):
  00-general.yaml              always, from 03-llama-swap-core.json
  10-local-llm-inference.yaml  only when this host is an inference endpoint
                               (container backend AND inference devices AND
                               the RAM floor, docs/d087). The probe is a PORT:
                               main(deps) takes it, so a caller supplies an
                               endpoint instead of an ambient variable that
                               re-gates a production run (docs/d060).
"""

import json
import os
import sys
import traceback
from pathlib import Path
from types import SimpleNamespace
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

import curation
import log
from artifact import write_artifact
from failure import Failure, failure
from host_capabilities import (
    INFERENCE_MIN_RAM_GIB,
    detect_gpu_devices,
    has_podman,
    total_mem_gib,
)
from model_entries import shard_one
from reasoning import reasoning_facts

LLAMA_SERVER_MACRO = "${LLAMA_SERVER}"
HUB_GUEST = "/home/ubuntu/.cache/huggingface/hub"

THIS_HOST = SimpleNamespace(
    has_podman=has_podman,
    gpu_devices=detect_gpu_devices,
    total_mem_gib=total_mem_gib,
)


def host_deps():
    hub_cache = os.environ.get("HF_HUB_CACHE")
    if hub_cache is None:
        xdg = os.environ.get("XDG_CACHE_HOME")
        base = xdg if xdg is not None else os.path.join(os.path.expanduser("~"), ".cache")
        hub_cache = os.path.join(base, "huggingface", "hub")
    return {"endpoint": THIS_HOST, "hub_cache_dir": hub_cache}


def load_core(script_dir):
    return json.loads(
        (Path(script_dir) / "03-llama-swap-core.json").read_text(encoding="utf-8")
    )


def write_config_d(config_dir, name, obj):
    config_dir = Path(config_dir)
    config_dir.mkdir(parents=True, exist_ok=True)
    path = write_artifact(
        config_dir / name,
        json.dumps(obj, ensure_ascii=False, indent=2) + "\n",
    )
    log.info("wrote config.d layer", path=path)


def generate_general(script_dir, config_dir):
    core = load_core(script_dir)
    core.pop("models", None)
    write_config_d(config_dir, "00-general.yaml", core)


def require_visible_hub(hub_host):
    reason = None
    try:
        path = Path(hub_host)
        if path.is_dir():
            os.listdir(path)
        else:
            reason = "not a directory"
    except OSError as error:
        reason = error.strerror or str(error)
    if reason is None:
        return
    raise failure(
        "the HF hub cache is not visible — every baked path would be unverified "
        "(point HF_HUB_CACHE at the mount, or provision it with ./40-provision-models.py)",
        95,
        {"hub": str(hub_host), "reason": reason},
    )


def bake_snapshot_paths(hub_host, m, manifests, lib_dir):
    repo = m["hf-repo"].split(":")[0]
    repo_dir = f"models--{repo.replace('/', '--')}"
    snapshots_dir = Path(hub_host) / repo_dir / "snapshots"

    candidates = []
    try:
        sha = (Path(hub_host) / repo_dir / "refs" / "main").read_text(encoding="utf-8").strip()
        if sha:
            candidates.append(sha)
    except FileNotFoundError:
        pass
    try:
        candidates.extend(sorted(os.listdir(snapshots_dir)))
    except FileNotFoundError:
        pass

    required = list(curation.entry_shards(m, manifests, lib_dir))
    if m.get("mmproj"):
        required.append(m["mmproj"])
    if m.get("model-draft"):
        required.append(m["model-draft"])

    def guest_paths(sha):
        snap_guest = f"{HUB_GUEST}/{repo_dir}/snapshots/{sha}"
        return {
            "modelPath": f"{snap_guest}/{shard_one(m['model'])}",
            "shardPaths": [
                f"{snap_guest}/{shard}"
                for shard in curation.entry_shards(m, manifests, lib_dir)[1:]
            ],
            "mmprojPath": f"{snap_guest}/{m['mmproj']}" if m.get("mmproj") else None,
            "draftPath": f"{snap_guest}/{m['model-draft']}" if m.get("model-draft") else None,
        }

    for sha in candidates:
        snapshot = snapshots_dir / sha
        missing = [file for file in required if not (snapshot / file).exists()]
        if missing:
            continue
        return guest_paths(sha)

    sha = candidates[0] if candidates else curation.repo_manifest(manifests, lib_dir, repo)["commit"]
    if sha is None:
        raise RuntimeError(
            f"no cached snapshot and no committed manifest commit to bake {m['hf-repo']} against"
        )
    log.warn(
        "no cached HF snapshot carries this entry — run ./40-provision-models.py; baking unverified paths",
        repo=repo,
        sha=sha,
        snapshotsChecked=len(candidates),
        required=required,
    )
    return guest_paths(sha)


def read_curated(curated_dir):
    out = {}
    for name in os.listdir(curated_dir):
        if not name.endswith(".json"):
            continue
        record = json.loads((Path(curated_dir) / name).read_text(encoding="utf-8"))
        out[record["repo"]] = record
    return out


def resolved_files(m, manifests, lib_dir):
    files = list(curation.entry_shards(m, manifests, lib_dir))
    if m.get("mmproj"):
        files.append(m["mmproj"])
    if m.get("model-draft"):
        files.append(m["model-draft"])
    return files


def generate_local_inference(script_dir, hub_host, gguf_facts, manifests):
    script_dir = Path(script_dir)
    lib_dir = script_dir / "lib"
    config_dir = script_dir / "config.d"
    curated_dir = lib_dir / "curated"
    require_visible_hub(hub_host)
    model_data: dict[str, Any] = json.loads(
        (script_dir / "07-model-entries.json").read_text(encoding="utf-8")
    )
    image_tokens = curation.index_image_tokens(model_data["models"])
    curated = read_curated(curated_dir)
    rows_by_label = {row["hf-repo"]: row for row in model_data["models"]}
    served_labels = set()
    for record in curated.values():
        served_labels.update(record["entries"])
    for label in served_labels:
        if label not in rows_by_label:
            raise RuntimeError(
                f"lib/curated/ names {label}, which 07-model-entries.json does not carry — re-run 30-curate.py"
            )
    entries = [row for row in model_data["models"] if row["hf-repo"] in served_labels]

    models = {}
    for raw in entries:
        m: dict[str, Any] = {**curation.DEFAULTS, **raw}
        curation.resolve_entry_files(m, manifests, lib_dir, image_tokens)
        native = curation.facts_ctx_native(gguf_facts, m)
        ctx_size = m.get("ctx-size")
        if ctx_size is None:
            ctx_size = native if native is not None else curation.CTX_FALLBACK
        if (
            curation.bytes_vram_share(curation.served_weight_bytes(m, manifests, lib_dir))
            > curation.KV_BOUND_WEIGHT_SHARE
        ):
            ctx_size = min(ctx_size, curation.KV_BOUND_CTX)
        if native is None:
            log.warn(
                "no GGUF facts for this entry — serving the fallback context (run ./40-provision-models.py)",
                repo=m["hf-repo"],
                model=m["model"],
                ctxSize=ctx_size,
            )
        elif ctx_size > native:
            log.warn(
                "pinned ctx-size exceeds the header's context_length — clamping to the header",
                repo=m["hf-repo"],
                pinned=m.get("ctx-size"),
                native=native,
            )
            ctx_size = native
        ctx_size = min(ctx_size, curation.CTX_CAP)
        baked = bake_snapshot_paths(hub_host, m, manifests, lib_dir)
        repo = m["hf-repo"].split(":")[0]
        shipped = set(curated.get(repo, {}).get("files", []))
        for file in resolved_files(m, manifests, lib_dir):
            if file not in shipped:
                raise RuntimeError(
                    f"the row {m['hf-repo']} resolves {file}, which its curated manifest does not carry — re-run 30-curate.py"
                )
        vision = baked["mmprojPath"] is not None
        modalities = ["text", "image"] if vision else ["text"]
        cmd = LLAMA_SERVER_MACRO
        if not vision:
            cmd += " ${0text}"
        if vision:
            min_tokens = (
                m["image-min-tokens"]
                if m.get("image-min-tokens") is not None
                else curation.IMAGE_TOKENS_DEFAULT
            )
            max_tokens = (
                m["image-max-tokens"]
                if m.get("image-max-tokens") is not None
                else curation.IMAGE_TOKENS_DEFAULT
            )
            cmd += f" --image-min-tokens {min_tokens} --image-max-tokens {max_tokens}"
        if m.get("__argv"):
            cmd += f" {m['__argv']}"
        if m.get("override-tensor"):
            if "=" not in str(m["override-tensor"]):
                raise RuntimeError(
                    f"model {m['hf-repo']} needs override-tensor as <pattern>=<buffer>, "
                    f"got {json.dumps(m['override-tensor'])}"
                )
            cmd += f" -ot {m['override-tensor']}"
        cmd += f" --cache-type-k {m['cache-type-k']}"
        cmd += f" --cache-type-v {m['cache-type-v']}"
        cmd += f" --ctx-size {ctx_size}"
        if "speculation" in m and m["speculation"] is not False:
            raise RuntimeError(
                f"model {m['hf-repo']} carries speculation: {json.dumps(m['speculation'])} — "
                "the key switches speculation OFF and takes only false"
            )
        launches_speculation = m.get("speculation") is not False
        speculates = launches_speculation and (
            baked["draftPath"] is not None or m.get("spec-type")
        )
        if speculates:
            cmd += f" --spec-type {m.get('spec-type') or curation.DEFAULT_SPEC_TYPE}"
            if m["cache-type-k"] != "f16":
                cmd += f" --spec-draft-type-k {m['cache-type-k']}"
            if m["cache-type-v"] != "f16":
                cmd += f" --spec-draft-type-v {m['cache-type-v']}"
        if not (
            isinstance(m["parallel"], int)
            and not isinstance(m["parallel"], bool)
            and m["parallel"] in (1, 2)
        ):
            raise RuntimeError(
                f"model {m['hf-repo']} needs --parallel 1 or --parallel 2, "
                f"got {json.dumps(m['parallel'])}"
            )
        cmd += f" --parallel {m['parallel']}"
        cmd += f" --model {baked['modelPath']}"
        if baked["shardPaths"]:
            cmd += f" --shard {','.join(baked['shardPaths'])}"
        if vision:
            cmd += f" --mmproj {baked['mmprojPath']}"
        if baked["draftPath"] and launches_speculation:
            cmd += f" --model-draft {baked['draftPath']}"

        model_id = m["hf-repo"]
        if model_id in models:
            raise RuntimeError(
                f'duplicate derived model id "{model_id}" — two entries serve the same repo:quant; '
                "fix 07-model-entries.json"
            )
        reasoning = reasoning_facts(model_id)
        metadata = {
            "id": model_id,
            "reasoning": reasoning["reasoning"],
            "input": modalities,
            "contextWindow": ctx_size,
            "maxTokens": ctx_size,
        }
        if "compat" in reasoning:
            metadata["compat"] = reasoning["compat"]
        if reasoning.get("thinkingLevelMap") is not None:
            metadata["thinkingLevelMap"] = reasoning["thinkingLevelMap"]
        models[model_id] = {
            "cmd": cmd,
            "capabilities": {"in": modalities, "out": ["text"], "context": ctx_size},
            "metadata": metadata,
        }

    write_config_d(config_dir, "10-local-llm-inference.yaml", {"models": models})
    log.info(
        "local-inference layer written",
        dir=str(config_dir),
        models=len(models),
    )


def main(deps=None):
    if deps is None:
        deps = host_deps()
    log.set_tool("llm-local-inference/generate-config")
    script_dir = Path(__file__).resolve().parent
    lib_dir = script_dir / "lib"
    config_dir = script_dir / "config.d"
    hub_host = deps.get("hub_cache_dir", deps.get("hubCacheDir"))
    gguf_facts = json.loads((lib_dir / "gguf-facts.json").read_text(encoding="utf-8"))
    manifests = {}
    generate_general(script_dir, config_dir)

    endpoint = deps["endpoint"]
    if hasattr(endpoint, "has_podman"):
        podman = endpoint.has_podman()
        gpu_devices = endpoint.gpu_devices()
        host_ram_gib = endpoint.total_mem_gib()
    else:
        podman = endpoint.hasPodman()
        gpu_devices = endpoint.gpuDevices()
        host_ram_gib = endpoint.totalMemGiB()
    inference_viable = (
        podman
        and len(gpu_devices) > 0
        and host_ram_gib >= INFERENCE_MIN_RAM_GIB
    )

    if inference_viable:
        generate_local_inference(script_dir, hub_host, gguf_facts, manifests)
        (config_dir / "launch-gguf.sh").unlink(missing_ok=True)
        log.info(
            "local-inference layer generated",
            podman=podman,
            gpuDevices=len(gpu_devices),
            ramGiB=host_ram_gib,
        )
    else:
        for name in (
            "10-local-llm-inference.yaml",
            "10-local-llm-inference.paths",
            "launch-gguf.sh",
        ):
            (config_dir / name).unlink(missing_ok=True)
        raise failure(
            "host is not an inference endpoint (no podman, no inference devices, or RAM below the floor) — the layer is host-gated (docs/d087)",
            94,
            {
                "podman": podman,
                "gpuDevices": len(gpu_devices),
                "ramGiB": host_ram_gib,
                "minRamGiB": INFERENCE_MIN_RAM_GIB,
            },
        )

    log.info(
        "config.d ready",
        dir=str(config_dir),
        layers=[
            name for name in os.listdir(config_dir) if (config_dir / name).is_file()
        ],
    )


if __name__ == "__main__":
    try:
        if len(sys.argv) > 1:
            raise failure("usage: 80-generate-config.py   # takes no arguments", 64)
        main()
    except Exception as error:  # noqa: BLE001 - the one top-level handler
        if not isinstance(error, Failure):
            log.error("local-inference generation failed", error=traceback.format_exc())
            raise SystemExit(1)
        log.error(str(error), **error.fields)
        raise SystemExit(error.exit_code)
