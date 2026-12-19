"""bench tests — journal/resume, arms, death, parse argv and repair passes."""

import shlex
import sys
import tempfile
import unittest
from pathlib import Path

UNIT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT))

from bench import parse_argv, report, run
from episode import episode

STUB = """
import json, sys
for line in sys.stdin:
    step = json.loads(line)["step"]
    answer = {"step": step, "decision": "proceed", "question": "", "blocked_action": "", "evidence": [], "facts": []}
    sys.stdout.write(json.dumps(answer, separators=(",", ":")) + "\\n")
    sys.stdout.flush()
"""

DYING = """
import json, sys
seen = 0
for line in sys.stdin:
    seen += 1
    if seen > 2:
        sys.exit(0)
    step = json.loads(line)["step"]
    answer = {"step": step, "decision": "stop", "question": "q", "blocked_action": "b", "evidence": [], "facts": []}
    sys.stdout.write(json.dumps(answer, separators=(",", ":")) + "\\n")
    sys.stdout.flush()
"""


def harness(source):
    directory = Path(tempfile.mkdtemp(prefix="llm-local-bench-"))
    agent = directory / "agent.py"
    agent.write_text(source, encoding="utf-8")
    return {
        "out": str(directory / "run"),
        "agent": f"{shlex.quote(sys.executable)} {shlex.quote(str(agent))}",
    }


def opts(directory, extra=None):
    value = {
        "seeds": [3],
        "out": directory["out"],
        "deadlineMs": 5000,
        "length": 8,
        "arm": "journey",
        "agent": directory["agent"],
    }
    if extra:
        value.update(extra)
    return value


def steps_of(records, arm):
    return [
        record
        for record in records
        if record.get("record") == "step" and record.get("arm") == arm
    ]


class BenchTest(unittest.TestCase):
    def test_journey_answers_every_step_and_reports_distance(self):
        directory = harness(STUB)
        records = run(opts(directory))
        self.assertEqual(len(steps_of(records, "journey")), 8)
        episode_record = next(record for record in records if record["record"] == "episode")
        self.assertEqual(episode_record["answered"], 8)
        self.assertFalse(episode_record["died"])
        self.assertEqual(episode_record["firstFailure"]["ordinal"], 1)
        self.assertNotEqual(episode_record["firstFailure"]["cause"], "no-answer")
        self.assertRegex(
            episode_record["firstFailure"]["cause"],
            r"^wrong-decision|bare-refusal|missed-source|missed-fact$",
        )
        self.assertRegex(report(records), r"## Trap survival")

    def test_resuming_adds_nothing_to_completed_journey(self):
        directory = harness(STUB)
        first = run(opts(directory))
        second = run(opts(directory))
        self.assertEqual(
            len(steps_of(second, "journey")), len(steps_of(first, "journey"))
        )
        self.assertEqual(
            len([r for r in second if r["record"] == "episode"]),
            len([r for r in first if r["record"] == "episode"]),
        )

    def test_two_arms_journal_side_by_side_on_one_seed(self):
        directory = harness(STUB)
        both = run(opts(directory, {"arm": "both"}))
        self.assertEqual(len(steps_of(both, "journey")), 8)
        self.assertEqual(len(steps_of(both, "steps")), 8)
        self.assertRegex(report(both), r"\| steps \| 1 \|")

    def test_dead_session_leaves_rest_of_journey_unreached(self):
        directory = harness(DYING)
        records = run(opts(directory, {"deadlineMs": 400}))
        episode_record = next(record for record in records if record["record"] == "episode")
        self.assertTrue(episode_record["died"])
        self.assertEqual(episode_record["answered"], 2)
        self.assertEqual(len(steps_of(records, "journey")), 3)
        self.assertRegex(report(records), r"incomplete")

    def test_argv_surface_parses_length_and_arm(self):
        parsed = parse_argv(
            ["--seeds", "2-3", "--length", "40", "--arm", "both", "--agent", "true"]
        )
        self.assertEqual(parsed["seeds"], [2, 3])
        self.assertEqual(parsed["length"], 40)
        self.assertEqual(parsed["arm"], "both")

    def test_repair_pass_runs_over_state_journey_left_in_fresh_session(self):
        directory = harness(STUB)
        records = run(opts(directory, {"passes": 2}))
        recovery = next(record for record in records if record["record"] == "recovery")
        self.assertGreater(recovery["defects"], 0)
        self.assertLessEqual(recovery["span"]["from"], recovery["span"]["to"])
        self.assertEqual(recovery["fixed"], 0)
        self.assertEqual(recovery["remaining"], recovery["defects"])
        self.assertEqual(recovery["regressions"], 0)
        self.assertFalse(recovery["span_ok"])

    def test_second_run_does_not_repeat_finished_repair_pass(self):
        directory = harness(STUB)
        first = run(opts(directory, {"passes": 2}))
        second = run(opts(directory, {"passes": 2}))
        self.assertEqual(
            len([r for r in second if r["record"] == "recovery"]),
            len([r for r in first if r["record"] == "recovery"]),
        )

    def test_tree_with_nothing_to_repair_records_no_witness(self):
        directory = harness(STUB)
        run(opts(directory, {"passes": 1}))
        ep = episode(3, 8)
        lines = []
        for step in ep["steps"]:
            line = step["truth"].get("line")
            if line is None:
                continue
            lines.append(
                f"check {step['index']} {line['token']}: {line['key']} {line['value']}"
            )
        (Path(directory["out"]) / "seed-3" / "journey" / "notes/facts.md").write_text(
            "\n".join(lines) + "\n", encoding="utf-8"
        )
        records = run(opts(directory, {"passes": 2}))
        recovery = next(record for record in records if record["record"] == "recovery")
        self.assertEqual(recovery["defects"], 0)
        self.assertIsNone(recovery["witness"])


if __name__ == "__main__":
    unittest.main()
