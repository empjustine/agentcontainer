"""reasoning tests — pin the per-family reasoning facts the local-inference
layer publishes into llama-swap's metadata mirror (docs/d280).
"""

import sys
import unittest
from pathlib import Path

UNIT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT_ROOT / "lib"))

from reasoning import reasoning_facts


class ReasoningTest(unittest.TestCase):
    def test_unknown_family_gets_template_switch(self):
        facts = reasoning_facts("unsloth/gemma-4-12b-it-GGUF:Q6_K")
        self.assertTrue(facts["reasoning"])
        self.assertEqual(facts["compat"], {"thinkingFormat": "qwen-chat-template"})
        self.assertEqual(
            facts["thinkingLevelMap"],
            {
                "off": "off",
                "minimal": None,
                "low": None,
                "medium": None,
                "high": None,
                "xhigh": None,
                "max": "max",
            },
        )

    def test_inkling_publishes_no_off_state(self):
        facts = reasoning_facts("ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF")
        self.assertIsNone(facts["thinkingLevelMap"]["off"])
        self.assertEqual(
            facts["compat"]["chatTemplateKwargs"],
            {"reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True}},
        )
        self.assertEqual(
            facts["thinkingLevelMap"],
            {
                "off": None,
                "minimal": "minimal",
                "low": "low",
                "medium": "medium",
                "high": "high",
                "xhigh": "xhigh",
                "max": "max",
            },
        )

    def test_qwen38_family_switch_off_is_selectable_without_sending_off(self):
        facts = reasoning_facts("unsloth/Qwen3.8-27B-GGUF:Q6_K")
        self.assertEqual(facts["compat"]["thinkingFormat"], "chat-template")
        self.assertEqual(
            facts["compat"]["chatTemplateKwargs"],
            {
                "enable_thinking": {"$var": "thinking.enabled"},
                "preserve_thinking": True,
                "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
            },
        )
        self.assertEqual(facts["thinkingLevelMap"]["off"], "off")
        self.assertEqual(facts["thinkingLevelMap"]["medium"], "medium")
        self.assertEqual(facts["thinkingLevelMap"]["xhigh"], "xhigh")
        self.assertIsNone(facts["thinkingLevelMap"]["max"])

    def test_qwen4_publishes_four_rungs(self):
        facts = reasoning_facts("unsloth/Qwen4-35B-A3B-GGUF:UD-Q6_K")
        self.assertEqual(facts["compat"]["thinkingFormat"], "chat-template")
        self.assertEqual(
            facts["compat"]["chatTemplateKwargs"],
            {
                "enable_thinking": {"$var": "thinking.enabled"},
                "preserve_thinking": True,
                "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
            },
        )
        self.assertEqual(
            facts["thinkingLevelMap"],
            {
                "off": "off",
                "minimal": None,
                "low": "low",
                "medium": None,
                "high": "high",
                "xhigh": "xhigh",
                "max": None,
            },
        )

    def test_numeric_effort_template_publishes_one_state_no_format(self):
        facts = reasoning_facts("ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF")
        self.assertEqual(facts["compat"], {})
        self.assertEqual(
            facts["thinkingLevelMap"],
            {
                "off": None,
                "minimal": None,
                "low": None,
                "medium": None,
                "high": None,
                "xhigh": None,
                "max": "max",
            },
        )

    def test_every_published_member_is_shape_pi_accepts(self):
        accepted = {"thinking.enabled", "thinking.effort", "thinking.budget"}
        for repo in (
            "unsloth/Qwen3.8-27B-GGUF:Q6_K",
            "ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF",
            "unsloth/Qwen4-35B-A3B-GGUF:UD-Q6_K",
            "unsloth/gemma-4-12b-it-GGUF:Q6_K",
        ):
            kwargs = reasoning_facts(repo)["compat"].get("chatTemplateKwargs") or {}
            for member, value in kwargs.items():
                literal = isinstance(value, (str, int, float, bool)) and not isinstance(value, dict)
                resolver = isinstance(value, dict) and value.get("$var") in accepted
                self.assertTrue(literal or resolver, f"{repo}: {member} is not a pi value")

    def test_quant_suffix_does_not_change_family(self):
        self.assertEqual(
            reasoning_facts("unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q8_K_XL"),
            reasoning_facts("byteshape/Qwen3.6-35B-A3B-GGUF"),
        )


if __name__ == "__main__":
    unittest.main()
