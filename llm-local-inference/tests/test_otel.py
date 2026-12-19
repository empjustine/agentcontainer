"""otel tests — python log.py OTel hooks stay inert without an endpoint."""

import contextlib
import io
import sys
import unittest
from pathlib import Path

UNIT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT_ROOT / "lib"))

import log
import otel


class OtelTest(unittest.TestCase):
    def test_python_log_hooks_stay_inert_without_endpoint(self):
        self.assertFalse(otel.init_otel("test-python"))
        seen = []
        log.set_otel_context(lambda: {"trace_id": "a" * 32, "span_id": "b" * 16})
        log.set_otel_emitter(
            lambda level, msg, fields, sev: seen.append((level, msg, fields, sev))
        )
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            log.info("python hook test", answer=42)
        line = buf.getvalue()
        self.assertIn('"trace_id":"' + "a" * 32 + '"', line)
        self.assertIn('"span_id":"' + "b" * 16 + '"', line)
        self.assertIn('"answer":42', line)
        self.assertEqual(
            seen,
            [
                (
                    "info",
                    "python hook test",
                    {"answer": 42, "trace_id": "a" * 32, "span_id": "b" * 16},
                    9,
                )
            ],
        )


if __name__ == "__main__":
    unittest.main()
