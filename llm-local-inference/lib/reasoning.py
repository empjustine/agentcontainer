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

SWITCH_ONLY = {
    "reasoning": True,
    "compat": {"thinkingFormat": "qwen-chat-template"},
    "thinkingLevelMap": {
        "off": "off",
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
        # Qwen3.6/3.8 templates read both keys: enable_thinking switches the
        # mode, preserve_thinking keeps prior turns' reasoning, and
        # reasoning_effort is what the qwen38 macro already passes at launch.
        re.compile(r"/Qwen3\.[68]-"),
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
                "off": "off",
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
        # Qwen4's template takes effort as a string and turns thinking off with
        # enable_thinking; preserve_thinking matches the qwen4 launch macro.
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
                "off": "off",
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
