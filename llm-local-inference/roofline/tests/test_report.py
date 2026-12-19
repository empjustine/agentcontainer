"""Report output snapshots (table, NDJSON, CSV) over the committed facts."""

import io
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOFLINE = HERE.parent
sys.path.insert(0, str(ROOFLINE))

import report


class ReportSnapshotTest(unittest.TestCase):
    def render(self, args):
        out = io.StringIO()
        report.main(args, out_stream=out)
        return out.getvalue()

    def test_table_snapshot(self):
        output = self.render(
            ["--model", "Inkling-2-Mini-GSQ-RCO-GGUF", "--contexts", "32768"]
        )
        expected = (HERE / "snapshots" / "table.txt").read_text(encoding="utf-8")
        self.assertEqual(output, expected)

    def test_ndjson_snapshot(self):
        output = self.render(
            [
                "--model",
                "Inkling-2-Mini-GSQ-RCO-GGUF",
                "--contexts",
                "32768",
                "--format",
                "ndjson",
            ]
        )
        expected = (HERE / "snapshots" / "grid.ndjson").read_text(encoding="utf-8")
        self.assertEqual(output, expected)

    def test_csv_snapshot(self):
        output = self.render(
            [
                "--model",
                "Inkling-2-Mini-GSQ-RCO-GGUF",
                "--contexts",
                "32768",
                "--format",
                "csv",
            ]
        )
        expected = (HERE / "snapshots" / "grid.csv").read_text(encoding="utf-8")
        self.assertEqual(output, expected)


if __name__ == "__main__":
    unittest.main()
