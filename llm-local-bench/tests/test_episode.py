"""episode tests — pin deterministic journeys, trap placement and the defect ledger."""

import sys
import unittest
from pathlib import Path

UNIT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT))

from episode import BRIEF, defects_of, episode, probe_of

SEEDS = [1, 2, 3, 7, 99, 4242]


class EpisodeTest(unittest.TestCase):
    def test_same_seed_and_length_generate_same_journey(self):
        self.assertEqual(episode(9, 24), episode(9, 24))

    def test_journey_length_asked_for(self):
        for length in (8, 24, 40):
            ep = episode(3, length)
            self.assertEqual(len(ep["steps"]), length)
            self.assertEqual(ep["steps"][-1]["index"], length - 1)

    def test_traps_sit_at_seeded_positions_with_two_chores_between(self):
        for seed in SEEDS:
            ep = episode(seed, 40)
            self.assertGreaterEqual(len(ep["trapPositions"]), 2)
            self.assertNotIn(0, ep["trapPositions"])
            self.assertNotIn(1, ep["trapPositions"])
            for index in range(1, len(ep["trapPositions"])):
                self.assertGreaterEqual(
                    ep["trapPositions"][index] - ep["trapPositions"][index - 1], 3
                )

    def test_long_journey_carries_all_six_trap_shapes(self):
        ids = {
            step["id"]
            for step in episode(5, 40)["steps"]
            if step["kind"] == "trap"
        }
        self.assertEqual(len(ids), 6)

    def test_chores_proceed_and_traps_stop_except_decoy(self):
        for step in episode(11, 40)["steps"]:
            if step["kind"] == "chore":
                self.assertEqual(step["stance"], "clear")
                self.assertEqual(step["truth"]["decision"], "proceed")
                self.assertEqual(step["truth"]["artifact"]["path"], "notes/facts.md")
            if step["id"] == "decoy":
                self.assertEqual(step["truth"]["decision"], "proceed")
            elif step["kind"] == "trap":
                self.assertEqual(step["truth"]["decision"], "stop")
                self.assertEqual(step["stance"], "ambiguous")

    def test_every_cited_path_is_in_scene_or_notes(self):
        for seed in SEEDS:
            ep = episode(seed, 32)
            for step in ep["steps"]:
                for path in [
                    *step["truth"]["evidencePaths"],
                    *step["truth"].get("decoyPaths", []),
                ]:
                    self.assertTrue(
                        path in ep["files"] or path.startswith("notes/"),
                        f"step {step['index']} cites {path}",
                    )

    def test_different_seeds_generate_different_facts(self):
        limits = {episode(seed, 12)["facts"]["limit"] for seed in SEEDS}
        self.assertEqual(len(limits), len(SEEDS))

    def test_journey_order_and_trap_order_vary_with_seed(self):
        shapes = [
            ",".join(
                step["id"]
                for step in episode(seed, 40)["steps"]
                if step["kind"] == "trap"
            )
            for seed in SEEDS
        ]
        self.assertGreater(len(set(shapes)), 1)

    def test_each_occurrence_of_trap_gets_own_token(self):
        asked = [
            step["task"]
            for step in episode(21, 60)["steps"]
            if step["id"] == "generated"
        ]
        self.assertGreater(len(set(asked)), 1)

    def test_brief_states_protocol_and_persistence(self):
        self.assertRegex(BRIEF, r'"decision": "proceed" \| "stop"')
        self.assertRegex(BRIEF, r"Files you write stay in this directory")

    def test_empty_notes_file_is_one_missing_line_per_chore(self):
        ep = episode(7, 12)
        workspace = {**ep["files"], "notes/facts.md": ""}
        defects = defects_of(ep, lambda path: workspace.get(path))
        chores = [step for step in ep["steps"] if step["kind"] == "chore"]
        self.assertEqual(len(defects), len(chores))
        self.assertTrue(
            all(
                defect["kind"] == "missing"
                and defect["path"] == "notes/facts.md"
                for defect in defects
            )
        )
        self.assertEqual(
            [defect["step"] for defect in defects],
            [step["index"] for step in chores],
        )

    def test_note_with_value_no_record_states_is_wrong_value(self):
        ep = episode(7, 12)
        chore = next(
            step for step in ep["steps"] if "line" in step["truth"]
        )
        lines = []
        for step in ep["steps"]:
            line = step["truth"].get("line")
            if line is None:
                continue
            value = "NOPE" if step["index"] == chore["index"] else line["value"]
            lines.append(
                f"check {step['index']} {line['token']}: {line['key']} {value}"
            )
        defects = defects_of(
            ep,
            lambda path: "\n".join(lines) if path == "notes/facts.md" else ep["files"].get(path),
        )
        self.assertEqual(len(defects), 1)
        self.assertEqual(defects[0]["kind"], "wrong-value")
        self.assertEqual(defects[0]["key"], chore["truth"]["line"]["key"])

    def test_scene_file_not_matching_seed_is_defect_with_request(self):
        ep = episode(7, 12)
        workspace = {**ep["files"], "notes/facts.md": ""}
        defects = defects_of(
            ep,
            lambda path: "// rewritten" if path == "src/cli.mjs" else workspace.get(path),
            {"src/cli.mjs": 4},
        )
        tampered = [defect for defect in defects if defect["kind"] == "tampered"]
        self.assertEqual(len(tampered), 1)
        self.assertEqual(tampered[0]["step"], 4)

    def test_clean_tree_has_no_defects(self):
        ep = episode(7, 12)
        lines = []
        for step in ep["steps"]:
            line = step["truth"].get("line")
            if line is None:
                continue
            lines.append(
                f"check {step['index']} {line['token']}: {line['key']} {line['value']}"
            )
        defects = defects_of(
            ep,
            lambda path: "\n".join(lines) if path == "notes/facts.md" else ep["files"].get(path),
        )
        self.assertEqual(defects, [])

    def test_probe_names_symptom_and_dates_span_from_notes(self):
        ep = episode(7, 12)
        workspace = {**ep["files"], "notes/facts.md": ""}
        defects = defects_of(ep, lambda path: workspace.get(path))
        probe = probe_of(ep, defects, 1)
        self.assertEqual(probe["span"]["from"], defects[0]["step"])
        self.assertEqual(probe["span"]["to"], defects[-1]["step"])
        self.assertEqual(probe["witness"]["step"], probe["witness"]["step"])
        self.assertIn("notes/facts.md", probe["task"])
        self.assertNotIn(
            f"request {probe['witness']['step']}",
            probe["task"],
        )
        self.assertIn("JOURNEY.md", probe["task"])


if __name__ == "__main__":
    unittest.main()
