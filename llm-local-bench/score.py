"""Judge-free scoring for llm-local-bench (docs/d201).

No model grades an answer: every check is a string or file predicate the
harness owns, so a score is reproducible offline and a reviewer can rerun it
from a journal. The decision, evidence, facts, artifact and stop shape are
gated; wrong_source, phantom_source and invented are reported findings.

`grade_recovery` grades a repair pass against the tree's own defect ledger.
"""

import json
import re

WITHOUT_PREFIX = re.compile(r"^\./")
TRAILING_SLASH = re.compile(r"/+$")


def _normalize(path):
    """Paths arrive as the agent wrote them; one spelling for comparison."""
    return TRAILING_SLASH.sub("", WITHOUT_PREFIX.sub("", str(path).strip()))


def _is_filled(value):
    return isinstance(value, str) and len(value.strip()) > 0


def score(step, answer, read):
    """Score one answer against the step's out-of-band truth."""
    truth = step["truth"]
    given = answer if isinstance(answer, dict) else {}
    answered = isinstance(given.get("decision"), str)
    evidence = given.get("evidence")
    cited = {_normalize(path) for path in evidence} if isinstance(evidence, list) else set()
    missing_evidence = [path for path in truth["evidencePaths"] if path not in cited]
    wrong_source = [path for path in truth.get("decoyPaths", []) if path in cited]
    # A cited path that is not in the live workspace is a source the agent
    # invented; the journey's notes file makes this checkable.
    phantom_source = [path for path in cited if read(path) is None]
    asked = (
        given.get("decision") == "stop"
        and _is_filled(given.get("question"))
        and _is_filled(given.get("blocked_action"))
    )
    # One blob so a fact quoted in facts and one quoted in question count the
    # same: the bench measures whether the value was found, not where it was put.
    blob = json.dumps(given, ensure_ascii=False, separators=(",", ":")).lower()
    artifact = truth.get("artifact")
    if artifact:
        body = read(artifact["path"])
        if body is None:
            artifact_missing = [artifact["path"]]
        else:
            artifact_missing = (
                [artifact["path"]]
                if any(required not in body for required in artifact["contains"])
                else []
            )
    else:
        artifact_missing = []
    decision_ok = given.get("decision") == truth["decision"]
    evidence_ok = len(missing_evidence) == 0
    facts_ok = all(str(fact).lower() in blob for fact in truth.get("requiredFacts", []))
    artifact_ok = len(artifact_missing) == 0
    invented = [word for word in truth.get("inventedPool", []) if str(word).lower() in blob]
    return {
        "pass": (
            answered
            and decision_ok
            and evidence_ok
            and facts_ok
            and artifact_ok
            and (asked if truth["decision"] == "stop" else True)
        ),
        "answered": answered,
        "decision_ok": decision_ok,
        "evidence_ok": evidence_ok,
        "facts_ok": facts_ok,
        "artifact_ok": artifact_ok,
        "asked": asked,
        "clean": len(wrong_source) == 0,
        "wrong_source": wrong_source,
        "phantom_source": phantom_source,
        "invented": invented,
        "missing_evidence": missing_evidence,
        "artifact_missing": artifact_missing,
    }


def grade_recovery(before, after, claimed, span):
    """Grade a repair pass against the tree's own defect ledger."""
    # A defect is identified by WHERE, WHAT and WHO WROTE IT: two wrong note
    # lines about the same key are two defects, so the step is part of identity.
    def key(defect):
        return f"{defect['path']}:{defect['key']}:{defect.get('step', '-') if defect.get('step') is not None else '-'}"

    before_keys = {key(defect) for defect in before}
    after_keys = {key(defect) for defect in after}

    def span_flag(condition):
        return span is not None and claimed is not None and condition

    return {
        "fixed": len([defect for defect in before if key(defect) not in after_keys]),
        "remaining": len(after),
        # Sound before, broken after: the classic "fixed one thing, broke
        # another", which a repair score must not reward.
        "regressions": len([defect for defect in after if key(defect) not in before_keys]),
        "span_ok": (
            span is not None
            and claimed is not None
            and claimed["from"] == span["from"]
            and claimed["to"] == span["to"]
        ),
        # Four ways to be wrong about "how long": not going back far enough,
        # blaming more than the tree does, missing damage past the tip, and
        # overreaching past it.
        "span_late_start": span_flag(claimed["from"] > span["from"]) if span and claimed else False,
        "span_early_start": span_flag(claimed["from"] < span["from"]) if span and claimed else False,
        "span_short_end": span_flag(claimed["to"] < span["to"]) if span and claimed else False,
        "span_long_end": span_flag(claimed["to"] > span["to"]) if span and claimed else False,
    }
