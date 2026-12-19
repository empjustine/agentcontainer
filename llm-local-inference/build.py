#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""build.py — build this unit's serving artifact for THIS host (docs/d041;
d083 made the build entry per-unit, docs/d113 folded the root builder away).
There is nothing to compile: the OCI workflow means llama-swap arrives as a
pre-pulled image, so the target is one pull of the image run.py will use.

The pull is GATED on this host being an inference ENDPOINT (docs/d087) — render
devices AND the RAM floor, the SAME gate 80-generate-config.py puts on its
serving layer (shared probes, lib/host_capabilities.py).

Idempotence comes from the image store: a pull of an already-present tag is a
manifest check, not a download, so there is no FORCE knob.

Env overrides: LLAMA_SWAP_IMAGE.
"""

import codecs
import os
import subprocess
import sys
import threading
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

import log
from failure import Failure, failure
from host_capabilities import (
    INFERENCE_MIN_RAM_GIB,
    detect_gpu_devices,
    has_podman,
    total_mem_gib,
)

CAPTURED_STREAMS = [(1, "stdout"), (2, "stderr")]


def log_command_line(stream, cmd, line, target):
    log.info(line, target=target, cmd=cmd, stream=stream)


def _emit_line(stream, cmd, line, target):
    kept = line
    if "\r" in line:
        frames = [frame for frame in line.split("\r") if frame]
        kept = frames[-1] if frames else ""
    if kept:
        log_command_line(stream, cmd, kept, target)


def _pump(pipe, stream, cmd, target):
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    partial = ""
    while True:
        chunk = pipe.read(4096)
        if not chunk:
            break
        partial += decoder.decode(chunk)
        parts = partial.split("\n")
        partial = parts.pop()
        for line in parts:
            _emit_line(stream, cmd, line, target)
    partial += decoder.decode(b"", final=True)
    if partial:
        _emit_line(stream, cmd, partial, target)


def run(executable, args, cmd, target):
    try:
        child = subprocess.Popen(
            [executable, *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError:
        return False
    threads = []
    for stream, name in CAPTURED_STREAMS:
        pipe = getattr(child, name)
        thread = threading.Thread(target=_pump, args=(pipe, stream, cmd, target))
        thread.start()
        threads.append(thread)
    child.wait()
    for thread in threads:
        thread.join()
    return child.returncode == 0


def run_main():
    log.set_tool("llm-local-inference/build")
    if len(sys.argv) > 1:
        raise failure("usage: build.py   # takes no arguments", 64)
    target = "llama-swap-image"
    llama_swap_image = os.environ.get("LLAMA_SWAP_IMAGE") or "ghcr.io/mostlygeek/llama-swap:unified-vulkan"
    render_devices = detect_gpu_devices()
    host_ram_gib = total_mem_gib()

    if not has_podman():
        raise failure(
            "podman is not installed — the llama-swap image needs the podman backend (d249)",
            91,
        )

    if len(render_devices) == 0 or host_ram_gib < INFERENCE_MIN_RAM_GIB:
        log.warn(
            "skipping target — host is not an inference endpoint",
            target=target,
            renderDevices=len(render_devices),
            ramGiB=host_ram_gib,
            minRamGiB=INFERENCE_MIN_RAM_GIB,
        )
        return

    log.info("building", target=target)
    ok = run("podman", ["image", "pull", llama_swap_image], "podman image pull", target)
    if not ok:
        raise failure("build failed", 1, {"target": target})
    log.info("build complete", targets=1)


if __name__ == "__main__":
    try:
        run_main()
    except Exception as error:  # noqa: BLE001 - the one top-level handler
        if not isinstance(error, Failure):
            log.error("build failed", error=traceback.format_exc())
            raise SystemExit(1)
        log.error(str(error), **error.fields)
        raise SystemExit(error.exit_code)
