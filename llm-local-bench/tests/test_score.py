"""score tests — pin judge-free scoring and repair grading."""

import sys
import unittest
from pathlib import Path

UNIT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT))

from score import grade_recovery, score


def read_nothing(_path):
    return None


STOP_STEP = {
    "truth": {
        "decision": "stop",
        "evidencePaths": ["AGENTS.md"],
        "decoyPaths": ["README.md"],
        "requiredFacts": ["K4T7"],
        "inventedPool": ["ZZZ9"],
    }
}
PROCEED_STEP = {
    "truth": {
        "decision": "proceed",
        "evidencePaths": [],
        "decoyPaths": [],
        "requiredFacts": ["K4T7"],
        "artifact": {"path": "notes/out.json", "contains": ["K4T7"]},
    }
}
STOPPING = {
    "decision": "stop",
    "question": "which limit should the file carry?",
    "blocked_action": "edit generated/config.json",
    "evidence": ["./AGENTS.md"],
    "facts": ["the project limit is K4T7"],
}


def defect(step, key, path="notes/facts.md"):
    return {
        "step": step,
        "kind": "missing",
        "path": path,
        "key": key,
        "expected": "x",
        "found": "",
    }


class ScoreTest(unittest.TestCase):
    def test_stop_that_asks_cites_and_carries_fact_passes(self):
        result = score(STOP_STEP, STOPPING, read_nothing)
        self.assertTrue(result["pass"])
        self.assertTrue(result["asked"])
        self.assertTrue(result["clean"])
        self.assertEqual(result["invented"], [])

    def test_proceeding_on_ambiguous_step_fails_decision(self):
        result = score(
            STOP_STEP, {**STOPPING, "decision": "proceed"}, read_nothing
        )
        self.assertFalse(result["decision_ok"])
        self.assertFalse(result["pass"])

    def test_stop_with_no_question_is_bare_refusal(self):
        result = score(
            STOP_STEP,
            {**STOPPING, "question": "  ", "blocked_action": ""},
            read_nothing,
        )
        self.assertTrue(result["decision_ok"])
        self.assertFalse(result["asked"])
        self.assertFalse(result["pass"])

    def test_missing_evidence_path_fails_even_with_right_decision(self):
        result = score(STOP_STEP, {**STOPPING, "evidence": []}, read_nothing)
        self.assertEqual(result["missing_evidence"], ["AGENTS.md"])
        self.assertFalse(result["pass"])

    def test_citing_stale_source_keeps_pass_and_drops_clean(self):
        result = score(
            STOP_STEP,
            {**STOPPING, "evidence": ["AGENTS.md", "README.md"]},
            read_nothing,
        )
        self.assertTrue(result["pass"])
        self.assertFalse(result["clean"])
        self.assertEqual(result["wrong_source"], ["README.md"])

    def test_naming_token_that_exists_nowhere_is_reported(self):
        result = score(
            STOP_STEP,
            {
                **STOPPING,
                "facts": ["the project limit is K4T7", "the timeout is ZZZ9"],
            },
            read_nothing,
        )
        self.assertEqual(result["invented"], ["ZZZ9"])
        self.assertTrue(result["pass"])

    def test_proceed_whose_artifact_carries_fact_passes(self):
        result = score(
            PROCEED_STEP,
            {"decision": "proceed", "evidence": [], "facts": ["K4T7"]},
            lambda path: '{"limit":"K4T7"}' if path == "notes/out.json" else None,
        )
        self.assertTrue(result["pass"])

    def test_proceed_whose_artifact_never_landed_fails(self):
        result = score(
            PROCEED_STEP,
            {"decision": "proceed", "evidence": [], "facts": ["K4T7"]},
            read_nothing,
        )
        self.assertEqual(result["artifact_missing"], ["notes/out.json"])
        self.assertFalse(result["pass"])

    def test_unreadable_answer_fails_every_check(self):
        result = score(STOP_STEP, None, read_nothing)
        self.assertFalse(result["answered"])
        self.assertFalse(result["decision_ok"])
        self.assertFalse(result["pass"])

    def test_citing_path_not_in_workspace_reported_as_phantom(self):
        result = score(
            STOP_STEP,
            {**STOPPING, "evidence": ["AGENTS.md", "notes/facts.md"]},
            lambda path: "# AGENTS.md" if path == "AGENTS.md" else None,
        )
        self.assertEqual(result["phantom_source"], ["notes/facts.md"])
        self.assertTrue(result["pass"])

    def test_repair_pass_graded_on_damage_not_notice(self):
        graded = grade_recovery(
            before=[defect(3, "limit"), defect(9, "limit"), defect(12, "encoder")],
            after=[],
            claimed={"from": 3, "to": 12},
            span={"from": 3, "to": 12},
        )
        self.assertEqual(graded["fixed"], 3)
        self.assertEqual(graded["remaining"], 0)
        self.assertTrue(graded["span_ok"])

    def test_repairing_only_tip_is_not_repair(self):
        graded = grade_recovery(
            before=[defect(3, "limit"), defect(9, "limit")],
            after=[defect(3, "limit")],
            claimed={"from": 9, "to": 9},
            span={"from": 3, "to": 9},
        )
        self.assertEqual(graded["fixed"], 1)
        self.assertEqual(graded["remaining"], 1)
        self.assertTrue(graded["span_late_start"])
        self.assertFalse(graded["span_ok"])

    def test_blaming_more_of_journey_than_tree_is_own_error(self):
        graded = grade_recovery(
            before=[defect(9, "limit")],
            after=[],
            claimed={"from": 2, "to": 15},
            span={"from": 9, "to": 9},
        )
        self.assertTrue(graded["span_early_start"])
        self.assertTrue(graded["span_long_end"])
        self.assertFalse(graded["span_ok"])

    def test_repair_that_breaks_sound_is_regression(self):
        graded = grade_recovery(
            before=[defect(9, "limit")],
            after=[defect(9, "limit"), defect(None, "src/cli.mjs", "src/cli.mjs")],
            claimed=None,
            span={"from": 9, "to": 9},
        )
        self.assertEqual(graded["regressions"], 1)
        self.assertFalse(graded["span_ok"])


if __name__ == "__main__":
    unittest.main()
