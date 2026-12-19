"""Host-capability probes shared by build.py and 80-generate-config.py.

One definition per capability, so "can this host serve local inference" cannot
drift between the builder and the generator (docs/d041, docs/d087). Probes are
silent — callers own the logging.
"""

import os
from pathlib import Path

# RAM floor of an inference endpoint: 16 GiB covers the small local GGUFs the
# default config serves with headroom for the OS. Hosts below it skip the
# llama-swap pull loudly and generation refuses the serving layer.
INFERENCE_MIN_RAM_GIB = 16


def has_podman():
    """Whether the podman backend is installed at its common fixed path.

    The launcher asks `shutil.which` at launch time and is the authority either
    way, so the gate only has to be right about the common install.
    """
    return Path("/usr/bin/podman").exists()


def detect_gpu_devices():
    """The dedicated inference render devices llama.cpp runs against.

    A present-but-broken driver is deliberately not probed — that is a run-time
    failure for the serving container to surface, not something a device-node
    check can honestly certify.
    """
    devices = []
    if Path("/dev/kfd").exists():
        devices.append("/dev/kfd")
    dri = Path("/dev/dri")
    if dri.is_dir():
        devices.extend(
            f"/dev/dri/{name}"
            for name in sorted(entry.name for entry in dri.iterdir())
            if name.startswith("renderD")
        )
    return devices


def total_mem_gib():
    """Total installed RAM in GiB — the hardware fact behind the inference
    endpoint gate (docs/d087), not a cgroup limit."""
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
        return pages * page_size / 1024**3
    except (AttributeError, OSError, ValueError):
        return 0.0
