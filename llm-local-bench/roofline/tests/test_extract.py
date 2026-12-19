"""Fact collector tests: synthetic GGUF headers, shard fallback and cache reads."""

import importlib.util
import json
import struct
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOFLINE = HERE.parent
spec = importlib.util.spec_from_file_location("extract", ROOFLINE / "extract.py")
extract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extract)


def _string(value):
    data = value.encode("utf-8")
    return struct.pack("<Q", len(data)) + data


def _metadata(entries):
    out = b""
    for key, value_type, value in entries:
        out += _string(key)
        if value_type == 8:
            out += struct.pack("<I", 8) + _string(value)
        elif value_type == 4:
            out += struct.pack("<I", 4) + struct.pack("<I", value)
        elif value_type == 9:
            elem_type, values = value
            out += struct.pack("<I", 9) + struct.pack("<IQ", elem_type, len(values))
            for item in values:
                out += struct.pack("<I", item) if elem_type == 4 else struct.pack("<H", item)
        else:
            raise AssertionError(f"unsupported metadata type {value_type}")
    return out


def write_gguf(path, metadata, tensors):
    """Write a header-only GGUF with ff32 tensors (type 0)."""
    data = b"GGUF" + struct.pack("<IQQ", 3, len(tensors), len(metadata))
    data += _metadata(metadata)
    for name, dims in tensors:
        data += _string(name)
        data += struct.pack("<I", len(dims))
        for dim in dims:
            data += struct.pack("<Q", dim)
        data += struct.pack("<I", 0) + struct.pack("<Q", 0)
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(data)
    return Path(path)


class ExtractTest(unittest.TestCase):
    def test_synthetic_gguf_header_and_facts(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = write_gguf(
                Path(tmp) / "model.gguf",
                [
                    ("general.architecture", 8, "llama"),
                    ("llama.block_count", 4, 2),
                    ("llama.embedding_length", 4, 10),
                    ("llama.attention.head_count", 4, 4),
                    ("llama.attention.head_count_kv", 4, 2),
                    ("llama.context_length", 4, 4096),
                    ("llama.expert_count", 4, 8),
                    ("llama.expert_used_count", 4, 2),
                ],
                [
                    ("token_embd.weight", (10, 10)),
                    ("output.weight", (10, 10)),
                    ("blk.0.attn_q.weight", (10, 10)),
                    ("blk.0.ffn_gate_exps.weight", (10, 10)),
                    ("blk.1.attn_k.weight", (10, 10)),
                    ("blk.1.ffn_down_exps.weight", (10, 10)),
                ],
            )
            header = extract.read_gguf_header(path)
            self.assertEqual(header["kv"]["general.architecture"], "llama")
            self.assertEqual(len(header["tensors"]), 6)
            facts = extract.facts_of(header, 2400)
            self.assertEqual(facts["arch"], "llama")
            self.assertEqual(facts["layers"], 2)
            self.assertEqual(facts["experts"], 8)
            self.assertEqual(facts["expertsUsed"], 2)
            self.assertEqual(facts["ctxNative"], 4096)
            self.assertEqual(facts["trunkBytes"], 800)
            self.assertEqual(facts["inputEmbeddingBytes"], 400)
            self.assertEqual(facts["outputBytes"], 400)
            self.assertEqual(facts["outputElems"], 100)
            self.assertEqual(facts["layerBytes"], [800, 800])
            self.assertEqual(facts["layerExpertBytes"], [400, 400])
            self.assertEqual(facts["layerKvElemsK"], [6, 6])
            self.assertEqual(facts["layerKvElemsV"], [6, 6])
            self.assertEqual(facts["layerElems"], [200, 200])
            self.assertEqual(facts["layerExpertElems"], [100, 100])
            self.assertEqual(facts["layerCtxCap"], [0, 0])

    def test_sliding_window_pattern_and_recurrent_cache_geometry(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = write_gguf(
                Path(tmp) / "windowed.gguf",
                [
                    ("general.architecture", 8, "llama"),
                    ("llama.block_count", 4, 3),
                    ("llama.embedding_length", 4, 10),
                    ("llama.attention.head_count", 4, 4),
                    ("llama.attention.head_count_kv", 9, (4, [2, 2, 2])),
                    ("llama.context_length", 4, 8192),
                    ("llama.attention.sliding_window", 4, 1024),
                    ("llama.attention.sliding_window_pattern", 9, (4, [0, 1, 1])),
                    ("llama.attention.key_length_swa", 4, 2),
                ],
                [
                    ("token_embd.weight", (10, 10)),
                    ("output.weight", (10, 10)),
                    ("blk.0.attn_q.weight", (10, 10)),
                    ("blk.1.attn_q.weight", (10, 10)),
                    ("blk.2.attn_q.weight", (10, 10)),
                ],
            )
            facts = extract.facts_of(extract.read_gguf_header(path), 2000)
            self.assertEqual(facts["layerCtxCap"], [0, 1024, 1024])
            self.assertEqual(facts["layerKvElemsK"], [6, 4, 4])
            self.assertEqual(facts["layerKvElemsV"], [6, 6, 6])

    def test_served_shards_replaces_only_missing_trailing_lookup_table(self):
        manifests = {
            "acme/split-GGUF": {
                "files": [
                    {"path": "a-00001-of-00002.gguf", "size": 10},
                    {"path": "a-Engram-Q8_0.gguf", "size": 4},
                    {"path": "a-Engram-BF16.gguf", "size": 8},
                ]
            }
        }
        self.assertEqual(
            extract.served_shards(manifests, "acme/split-GGUF", "a-00001-of-00002.gguf"),
            ["a-00001-of-00002.gguf", "a-Engram-BF16.gguf"],
        )
        self.assertEqual(
            extract.served_shards(manifests, "acme/split-GGUF", "whole.gguf"),
            ["whole.gguf"],
        )

    def test_main_collects_facts_from_fake_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / "hub" / "models--acme--model-GGUF" / "snapshots" / "abc"
            write_gguf(
                cache / "model-00001-of-00002.gguf",
                [
                    ("general.architecture", 8, "llama"),
                    ("llama.block_count", 4, 2),
                    ("llama.embedding_length", 4, 10),
                    ("llama.attention.head_count", 4, 4),
                    ("llama.attention.head_count_kv", 4, 2),
                    ("llama.context_length", 4, 4096),
                ],
                [
                    ("token_embd.weight", (10, 10)),
                    ("output.weight", (10, 10)),
                    ("blk.0.attn_q.weight", (10, 10)),
                ],
            )
            write_gguf(
                cache / "model-00002-of-00002.gguf",
                [("general.architecture", 8, "llama")],
                [("blk.1.attn_q.weight", (10, 10))],
            )
            manifests = root / "manifests"
            manifests.mkdir()
            (manifests / "acme--model-GGUF.json").write_text(
                json.dumps(
                    {
                        "repo": "acme/model-GGUF",
                        "commit": "abc",
                        "files": [
                            {"path": "model-00001-of-00002.gguf", "size": 1200},
                            {"path": "model-00002-of-00002.gguf", "size": 400},
                        ],
                    }
                ),
                encoding="utf-8",
            )
            entries = root / "07-model-entries.json"
            entries.write_text(
                json.dumps(
                    {
                        "models": [
                            {
                                "hf-repo": "acme/model-GGUF",
                                "model": "model-00001-of-00002.gguf",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            config = root / "10-local-llm-inference.yaml"
            config.write_text(
                json.dumps(
                    {
                        "models": {
                            "acme/model-GGUF": {
                                "metadata": {"id": "acme/model-GGUF"},
                                "capabilities": {"context": 8192},
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )
            out = root / "facts.json"
            previous = (extract.MODEL_DATA, extract.MANIFESTS, extract.SERVED_CONFIG, extract.OUT)
            old_hf_home = extract.os.environ.get("HF_HOME")
            extract.MODEL_DATA = entries
            extract.MANIFESTS = manifests
            extract.SERVED_CONFIG = config
            extract.OUT = out
            extract.os.environ["HF_HOME"] = str(root)
            try:
                self.assertEqual(extract.main(), 0)
            finally:
                extract.MODEL_DATA, extract.MANIFESTS, extract.SERVED_CONFIG, extract.OUT = previous
                if old_hf_home is None:
                    extract.os.environ.pop("HF_HOME", None)
                else:
                    extract.os.environ["HF_HOME"] = old_hf_home
            facts = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(facts["from"], "07-model-entries.json")
            self.assertEqual(len(facts["models"]), 1)
            model = facts["models"][0]
            self.assertEqual(model["id"], "acme/model-GGUF")
            self.assertEqual(model["servedContext"], 8192)
            self.assertEqual(model["layers"], 2)
            self.assertEqual(model["ctxNative"], 4096)
            self.assertIsNone(model["draft"])
            self.assertEqual(model["layerBytes"], [400, 400])


if __name__ == "__main__":
    unittest.main()
