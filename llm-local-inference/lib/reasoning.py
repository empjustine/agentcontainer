"""Per-family reasoning facts for the local farm.

llama.cpp puts the reasoning control in the model's Jinja template, so what
reaches the wire is a `chat_template_kwargs` member. This module is the single
place that records what each served family's template reads, so
80-generate-config.py can state it in the llama-swap `metadata` mirror (a pi
segment `models.json` entry) instead of every consumer re-deriving it.

Every entry is quoted from the family's own model card under model-cards/.
"""

import re
from typing import Any

# A family with no published ladder is registered as one-rung (max, "on"):
# the fleet does not offer off — off would send enable_thinking: false to a
# quantized backend that serves thinking-first (docs/d280).
SWITCH_ONLY = {
    "reasoning": True,
    "compat": {"thinkingFormat": "qwen-chat-template"},
    "thinkingLevelMap": {
        "off": None,
        "minimal": None,
        "low": None,
        "medium": None,
        "high": None,
        "xhigh": None,
        "max": "max",
    },
}

# A present, empty compat block says "published, and it names no format":
# both consumers read presence as authoritative and add no fallback format.
FIXED_AT_LAUNCH = {
    "reasoning": True,
    "compat": {},
    "thinkingLevelMap": {
        "off": None,
        "minimal": None,
        "low": None,
        "medium": None,
        "high": None,
        "xhigh": None,
        "max": "max",
    },
}

FAMILIES: list[tuple[re.Pattern[str], dict[str, Any]]] = [
    (
        # The embedded template accepts none/minimal/low/medium/high/xhigh/max;
        # the card's whole results table was measured at xhigh, and its lowest
        # setting does not fully disable reasoning (docs/d280).
        re.compile(r"/Inkling-2-Mini-"),
        {
            "reasoning": True,
            "compat": {
                "thinkingFormat": "chat-template",
                "chatTemplateKwargs": {
                    "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
                },
            },
            "thinkingLevelMap": {
                "off": None,
                "minimal": "minimal",
                "low": "low",
                "medium": "medium",
                "high": "high",
                "xhigh": "xhigh",
                "max": "max",
            },
        },
    ),
    (
        # Qwen3.6 templates read enable_thinking, preserve_thinking and
        # reasoning_effort; the launch macro pins only preserve_thinking and
        # the mode, and per-request requests drive the effort. The farm does
        # not offer off: quantized weights with quantized KV cache serve
        # thinking-first, so pi sends enable_thinking true with the effort.
        re.compile(r"/Qwen3\.6-"),
        {
            "reasoning": True,
            "compat": {
                "thinkingFormat": "chat-template",
                "chatTemplateKwargs": {
                    "enable_thinking": {"$var": "thinking.enabled"},
                    "preserve_thinking": True,
                    "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
                },
            },
            "thinkingLevelMap": {
                "off": None,
                "minimal": None,
                "low": None,
                "medium": "medium",
                "high": None,
                "xhigh": "xhigh",
                "max": None,
            },
        },
    ),
    (
        # Qwen3.8: the cards measure or default at xhigh, so the ladder offers
        # xhigh only — the session-default medium clamps up to it (docs/d285).
        # The vendor documents a switch to disable thinking, but the farm does
        # not offer off.
        re.compile(r"/Qwen3\.8-"),
        {
            "reasoning": True,
            "compat": {
                "thinkingFormat": "chat-template",
                "chatTemplateKwargs": {
                    "enable_thinking": {"$var": "thinking.enabled"},
                    "preserve_thinking": True,
                    "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
                },
            },
            "thinkingLevelMap": {
                "off": None,
                "minimal": None,
                "low": None,
                "medium": None,
                "high": None,
                "xhigh": "xhigh",
                "max": None,
            },
        },
    ),
    (
        # Muse-Glimmer: the cards publish low/medium/high/xhigh (default xhigh)
        # and the launch macro pins xhigh to match the card's default.
        re.compile(r"/Muse-Glimmer-1\.5-30B-"),
        {
            "reasoning": True,
            "compat": {
                "thinkingFormat": "chat-template",
                "chatTemplateKwargs": {
                    "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
                },
            },
            "thinkingLevelMap": {
                "off": None,
                "minimal": None,
                "low": "low",
                "medium": "medium",
                "high": "high",
                "xhigh": "xhigh",
                "max": None,
            },
        },
    ),
    (
        # NemoChonk: the cards publish low/high/max (default high); the launch
        # macro pins high to match the card's default.
        re.compile(r"/NemoChonk-Nano-95B-A7B-"),
        {
            "reasoning": True,
            "compat": {
                "thinkingFormat": "chat-template",
                "chatTemplateKwargs": {
                    "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
                },
            },
            "thinkingLevelMap": {
                "off": None,
                "minimal": None,
                "low": "low",
                "medium": None,
                "high": "high",
                "xhigh": None,
                "max": "max",
            },
        },
    ),
    (
        # Qwen4's template takes effort as a string; preserve_thinking matches
        # the qwen4 launch macro. The vendor documents enable_thinking as an
        # off switch equivalent to reasoning_effort=off — the farm does not
        # offer it.
        re.compile(r"/Qwen4-"),
        {
            "reasoning": True,
            "compat": {
                "thinkingFormat": "chat-template",
                "chatTemplateKwargs": {
                    "enable_thinking": {"$var": "thinking.enabled"},
                    "preserve_thinking": True,
                    "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
                },
            },
            "thinkingLevelMap": {
                "off": None,
                "minimal": None,
                "low": "low",
                "medium": None,
                "high": "high",
                "xhigh": "xhigh",
                "max": None,
            },
        },
    ),
    (
        # The dsv41 macro pins the numeric effort (50); the template's effort is
        # a number pi cannot map to a per-request level.
        re.compile(r"/DeepSeek-V4\.1-"),
        FIXED_AT_LAUNCH,
    ),
]


def reasoning_facts(hf_repo):
    """The reasoning facts for one served repo: the family row when matched,
    the switch-only default otherwise."""
    repo = hf_repo.split(":")[0] if ":" in hf_repo else hf_repo
    for pattern, facts in FAMILIES:
        if pattern.search(repo):
            return facts
    return SWITCH_ONLY
