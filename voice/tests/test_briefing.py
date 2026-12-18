import contextlib
import io
import json
import pathlib
import re
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import answers  # noqa: E402
from voice.answers import answer_question  # noqa: E402
from voice.briefing import build_briefing, to_speech  # noqa: E402

FIXTURE = pathlib.Path(__file__).with_name("report.fixture.json")


def entry(chore="docs-drift", text="the gate worked and said no at stage tests [failed]: two tests broke",
          run_id="compressed-9-c1", title="Fix the docs"):
    return {"runId": run_id, "chore": chore, "title": title, "text": text, "evidence": {}}


def report(runs=1, ok=True, problem=None, counts=None, **sections):
    base = {key: 0 for key in ("accepted", "rejected", "skipped", "failed", "incomplete", "resumed")}
    base.update(counts or {})
    base["runs"] = runs
    names = ("needsHuman", "wentWrong", "rejected", "changed", "ran")
    return {
        "counts": base,
        "sections": {name: sections.get(name, []) for name in names},
        "integrity": {"chain": {"ok": ok, "entries": 1, "head": "a" * 64, "problem": problem}, "attested": []},
        "sessions": [],
    }


def rejections(n):
    return report(runs=n, counts={"rejected": n},
                  rejected=[entry(run_id=f"compressed-9-c{i}") for i in range(n)])


def words(text):
    return len(text.split())


class BriefingTests(unittest.TestCase):
    def test_real_fixture(self):
        script = build_briefing(json.loads(FIXTURE.read_text(encoding="utf-8")))
        self.assertLess(words(script), 141)
        self.assertTrue(script.isascii())
        self.assertIn("six runs", script)
        self.assertIn("One item needs a human", script)
        self.assertIn("One run was rejected", script)
        self.assertIn("could not decide", script)
        self.assertIn("chain is verified", script)
        self.assertNotIn("compressed", script)
        self.assertNotIn("nightshift/", script)

    def test_rejection_counts_are_spoken_as_words(self):
        for n, phrase in ((1, "one rejection"), (2, "two rejections"), (3, "three rejections")):
            with self.subTest(n=n):
                script = build_briefing(rejections(n))
                self.assertIn(phrase, script)
                self.assertIn("rejected", script)

    def test_failed_incomplete_and_needs_human_counts(self):
        script = build_briefing(report(runs=5, counts={"failed": 2, "incomplete": 3},
                                       needsHuman=[entry(), entry()]))
        self.assertIn("two failed runs", script)
        self.assertIn("three incomplete runs", script)
        self.assertIn("Two items need a human", script)
        self.assertNotIn("Nothing needs", script)

    def test_many_items_are_cut_with_a_count(self):
        data = rejections(12)
        data["sections"]["needsHuman"] = [entry(text="gate could not decide: stage x is unavailable")] * 9
        data["sections"]["wentWrong"] = [entry(text="step build failed after 2 attempt(s): boom")] * 9
        script = build_briefing(data)
        self.assertLessEqual(words(script), 140)
        self.assertIn("twelve rejections", script)
        self.assertIn("Twelve runs were rejected", script)
        self.assertIn("Nine items need a human", script)
        self.assertRegex(script, r"And [a-z-]+ more\.")

    def test_long_reason_is_at_most_fourteen_words(self):
        reason = " ".join(f"w{chr(97 + i)}" for i in range(30))
        script = build_briefing(report(counts={"rejected": 1}, rejected=[entry(text=reason)]))
        self.assertIn("wn", script)
        self.assertNotIn("wo", script.split("rejected.")[1])

    def test_reason_when_no_stage_failed(self):
        text = "rejected with no gate stage failing; recorded reason: reviewer refused the diff"
        script = build_briefing(report(counts={"rejected": 1}, rejected=[entry(text=text)]))
        self.assertIn("reviewer refused the diff", script)

    def test_zero_runs_is_not_all_clear(self):
        script = build_briefing(report(runs=0))
        self.assertIn("no runs recorded", script)
        self.assertNotIn("Nothing needs", script)
        self.assertNotIn("all clear", script.lower())

    def test_broken_chain(self):
        script = build_briefing(report(ok=False, problem="entry 3 hash mismatch"))
        self.assertIn("NOT verified", script)
        self.assertIn("entry three hash mismatch", script.lower())
        self.assertIn("cannot be trusted", script)
        self.assertNotIn("Nothing needs", script)

    def test_all_empty_and_verified(self):
        self.assertIn("Nothing needs your attention.", build_briefing(report()))

    def test_noise_never_survives(self):
        dirty = ("`ops/harness/gate.mjs` at commit 49802219dbe96291dcf115a2f70385f838f52bc9 "
                 "\u2013 see C:\\repo\\a.json and 1a2b3c4d5e for compressed-9-c1 \u2192 done")
        data = report(counts={"rejected": 1}, rejected=[entry(text=dirty)],
                      needsHuman=[entry(text=dirty)], wentWrong=[entry(text=dirty)])
        for text in (to_speech(dirty), build_briefing(data), answer_question("rejected", data)):
            with self.subTest(text=text):
                self.assertTrue(text.isascii())
                for noise in ("`", "\u2013", "/", "\\", "gate.mjs", "a.json", "49802219", "1a2b3c4d", "compressed"):
                    self.assertNotIn(noise, text)

    def test_numbers(self):
        self.assertEqual(to_speech("42 of 1,200 tests"), "forty-two of 1200 tests")


class AnswerTests(unittest.TestCase):
    def setUp(self):
        self.data = report(
            runs=3,
            counts={"rejected": 1, "accepted": 1},
            needsHuman=[entry(text="accepted, needs merge")],
            wentWrong=[entry(text="build timed out")],
            rejected=[entry(text="the gate worked and said no at stage tests [failed]: broke")],
            changed=[entry(title="Bump a dependency")],
        )

    def test_each_branch(self):
        cases = (
            ("What got REJECTED?", "said no at stage tests"),
            ("what needs a human", "needs merge"),
            ("do you need me", "needs merge"),
            ("what went wrong", "build timed out"),
            ("what changed", "Bump a dependency"),
            ("what was accepted", "Bump a dependency"),
            ("is the integrity ok", "chain is verified"),
            ("check the chain", "chain is verified"),
            ("was it verified", "chain is verified"),
        )
        for question, expected in cases:
            with self.subTest(question=question):
                self.assertIn(expected, answer_question(question, self.data))

    def test_command_line_prints_the_same_answer_as_one_json_line(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = answers.main(["--report", str(FIXTURE), "--question", "what got rejected"])
        self.assertEqual(code, 0)
        self.assertEqual(len(out.getvalue().splitlines()), 1)
        data = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual(json.loads(out.getvalue()),
                         {"answer": answer_question("what got rejected", data)})

    def test_unknown_question(self):
        self.assertEqual(answer_question("what's on my calendar", self.data), "I don't have that.")

    def test_nothing_rejected_only_when_count_is_zero(self):
        self.assertIn("Nothing was rejected", answer_question("rejected", report()))
        missing = answer_question("rejected", report(counts={"rejected": 2}))
        self.assertNotIn("Nothing was rejected", missing)
        self.assertIn("Two runs were rejected", missing)

    def test_broken_chain_is_flagged_on_every_answer(self):
        self.data["integrity"]["chain"] = {"ok": False, "problem": "bad head"}
        self.assertIn("cannot be trusted", answer_question("what changed", self.data))

    def test_no_text_absent_from_the_report(self):
        template = set(
            "one run was rejected item needs a human thing went wrong change accepted "
            "the integrity chain is verified".split())
        source = set(re.findall(r"[a-z-]+", json.dumps(self.data).lower()))
        for question in ("rejected", "need me", "went wrong", "what changed", "chain"):
            with self.subTest(question=question):
                said = set(re.findall(r"[a-z-]+", answer_question(question, self.data).lower()))
                self.assertEqual(said - source - template, set())


if __name__ == "__main__":
    unittest.main()
