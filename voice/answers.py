"""Rules-only follow-up answers, built from the report and nothing else.

python -m voice.answers --report FILE --question TEXT prints {"answer": "..."}.
"""

import argparse
import json
import re
import sys

from .briefing import (
    chain_line,
    chain_ok,
    count,
    plural,
    rejection_reason,
    run_ids_of,
    section,
    sentence,
    spoken_item,
    to_speech,
    _first_words,
)

UNKNOWN = "I don't have that."

# First match wins.
_TOPICS = (
    ("rejected", r"\brejected\b"),
    ("needsHuman", r"\bneeds? (?:a )?human\b|\bneeds? me\b"),
    ("wentWrong", r"\bwent wrong\b"),
    ("changed", r"\bwhat(?: has|'s)? changed\b|\baccepted\b"),
    ("chain", r"\bintegrity\b|\bchain\b|\bverified\b"),
)


def _rejected(report, ids):
    items = section(report, "rejected")
    total = max(count(report, "rejected"), len(items))
    if not total:
        return ["Nothing was rejected."]
    lines = [f"{sentence(plural(total, 'run'))[:-1]} {'was' if total == 1 else 'were'} rejected."]
    lines += [spoken_item(i, ids, reason=rejection_reason(i, ids)) for i in items]
    if total > len(items):
        lines.append(sentence(f"{plural(total - len(items), 'rejection')} with no reason recorded"))
    return lines


def _needs_human(report, ids):
    items = section(report, "needsHuman")
    if not items:
        return ["Nothing is listed as needing a human."]
    header = f"{sentence(plural(len(items), 'item'))[:-1]} {'needs' if len(items) == 1 else 'need'} a human."
    return [header] + [spoken_item(i, ids) for i in items]


def _went_wrong(report, ids):
    items = section(report, "wentWrong")
    lines = []
    if items:
        lines.append(f"{sentence(plural(len(items), 'thing'))[:-1]} went wrong.")
        lines += [spoken_item(i, ids) for i in items]
    for key in ("failed", "incomplete"):
        if count(report, key):
            lines.append(sentence(plural(count(report, key), f"{key} run")))
    return lines or ["Nothing is recorded as gone wrong."]


def _changed(report, ids):
    items = section(report, "changed")
    total = max(count(report, "accepted"), len(items))
    if not total:
        return ["No accepted changes are recorded."]
    lines = [f"{sentence(plural(total, 'change'))[:-1]} {'was' if total == 1 else 'were'} accepted."]
    lines += [spoken_item(i, ids, reason=_first_words(to_speech(i.get("title"), ids))) for i in items]
    return lines


_BUILDERS = {
    "rejected": _rejected,
    "needsHuman": _needs_human,
    "wentWrong": _went_wrong,
    "changed": _changed,
}


def answer_question(question, report):
    asked = str(question or "").lower().replace("\u2019", "'")
    topic = next((name for name, pattern in _TOPICS if re.search(pattern, asked)), None)
    if topic is None:
        return UNKNOWN
    if topic == "chain":
        answer = chain_line(report)
    else:
        lines = _BUILDERS[topic](report, run_ids_of(report))
        if count(report, "runs") == 0:
            lines.insert(0, "There were no runs recorded.")
        if not chain_ok(report):
            lines.append(chain_line(report))
        answer = " ".join(lines)
    assert answer.isascii()
    return answer


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m voice.answers", description=__doc__)
    parser.add_argument("--report", required=True, help="report JSON file")
    parser.add_argument("--question", required=True)
    args = parser.parse_args(argv)
    try:
        with open(args.report, encoding="utf-8-sig") as handle:
            report = json.load(handle)
        if not isinstance(report, dict):
            raise ValueError("not a JSON object")
    except (OSError, ValueError) as error:
        print(f"cannot read report: {error}", file=sys.stderr)
        return 1
    print(json.dumps({"answer": answer_question(args.question, report)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
