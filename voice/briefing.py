"""Morning report object (ops/report/morning.mjs) -> a short spoken script.

Template only: no LLM, no network, standard library only. Every item spoken comes
from a field of the report; counts are never cut to meet the word cap.
"""

import argparse
import json
import re
import sys
import unicodedata

MAX_WORDS = 140
REASON_WORDS = 14

_ONES = (
    "zero one two three four five six seven eight nine ten eleven twelve thirteen "
    "fourteen fifteen sixteen seventeen eighteen nineteen"
).split()
_TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split()

_REPLACEMENTS = str.maketrans({
    "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201c": '"', "\u201d": '"', "\u201e": '"',
    "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": " - ", "\u2015": " - ",
    "\u2212": "-", "\u2026": "...", "\u2192": " to ", "\u21d2": " to ", "\u2190": " from ",
    "\u2022": " ", "\u00d7": " times ", "\u2264": " at most ", "\u2265": " at least ",
})

_PATH = re.compile(r"(?:[A-Za-z]:)?[\w.~@+-]*(?:[\\/]+[\w.~@+-]*)+")
_FILE = re.compile(r"(?<![\w.-])[\w-]+(?:\.[\w-]+)*\.(?:mjs|cjs|js|ts|json|ndjson|md|py|yml|yaml|txt|log|toml|lock)\b")
_HEX = r"(?=[0-9a-fA-F]*[0-9])(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{7,}"
_LABELLED_HASH = re.compile(r"\b(?:at )?(?:commit|sha|head|hash) [0-9a-f]{7,64}\b", re.IGNORECASE)
_HASH = re.compile(rf"\b(?:{_HEX}|[0-9a-fA-F]{{32,}})\b")
# Run id shapes the harness makes: <session>-c<n>, <timestamp>-<chore>, demo-<timestamp>.
_RUN_ID = r"(?:[\w-]+-c\d+|\d{14}-[\w-]+|demo-\d{14})"


def number_words(n):
    """Words up to 99, plain digits above."""
    if not 0 <= n <= 99:
        return str(n)
    if n < 20:
        return _ONES[n]
    tens, ones = divmod(n, 10)
    return _TENS[tens - 2] + (f"-{_ONES[ones]}" if ones else "")


def _replace_path(match):
    token = match.group(0)
    body = token.rstrip(".")
    tail = token[len(body):]
    if body.lower() in ("and/or", "n/a") or re.fullmatch(r"[\d/.]+", body) or not re.search(r"\w", body):
        return token
    is_run = re.search(rf"a run|{_RUN_ID}", body)
    return ("a run" if is_run else "a file") + tail


def to_speech(text, run_ids=()):
    """Clean record text so it can be read aloud. ASCII only."""
    out = str(text or "").translate(_REPLACEMENTS)
    out = unicodedata.normalize("NFKD", out).encode("ascii", "ignore").decode("ascii")
    out = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", out)
    out = re.sub(r"(?m)^\s*(?:#{1,6}|>|[-+*])\s+", "", out)
    out = re.sub(r"[`*~|]+", "", out)
    out = re.sub(r"(?<!\w)_+|_+(?!\w)", "", out)
    out = re.sub(r"\bhttps?://\S+?(?=[.,;:]?(?:\s|$))", "a link", out)
    for run_id in sorted({str(r) for r in run_ids if r}, key=len, reverse=True):
        out = re.sub(rf"(?:\b(?:run|session) )?(?<![\w\\/-]){re.escape(run_id)}(?![\w-])", "a run", out)
    out = _PATH.sub(_replace_path, out)
    out = _FILE.sub("a file", out)
    out = _LABELLED_HASH.sub("", out)
    out = _HASH.sub("", out)
    out = re.sub(rf"(?:\b(?:run|session) )?(?<![\w\\/-]){_RUN_ID}(?![\w-])", "a run", out)
    out = re.sub(r"\s*\[([^\]]*)\]", r", \1", out)
    out = re.sub(r"\b1 (\w+)\(s\)", r"1 \1", out)
    out = out.replace("(s)", "s")
    out = re.sub(r"(?<=\d),(?=\d{3}\b)", "", out)
    out = re.sub(
        r"(?<![A-Za-z0-9.])\d+(?![A-Za-z0-9]|\.\d)",
        lambda m: number_words(int(m.group(0))),
        out,
    )
    out = "".join(c if c.isprintable() else " " for c in out)
    out = re.sub(r"\s+", " ", out)
    return re.sub(r" +([.,;:!?])", r"\1", out).strip()


# ---- reading the report ----------------------------------------------------


def count(report, key):
    value = (report.get("counts") or {}).get(key)
    return value if isinstance(value, int) else 0


def section(report, name):
    return [i for i in (report.get("sections") or {}).get(name) or [] if isinstance(i, dict)]


def chain_of(report):
    return (report.get("integrity") or {}).get("chain") or {}


def chain_ok(report):
    return chain_of(report).get("ok") is True


def run_ids_of(report):
    items = [i for name in (report.get("sections") or {}) for i in section(report, name)]
    items += (report.get("integrity") or {}).get("attested") or []
    ids = {i.get("runId") for i in items}
    ids |= {s.get("sessionId") for s in report.get("sessions") or []}
    return tuple(str(i) for i in ids if i)


def plural(n, one, many=None):
    return f"{number_words(n)} {one if n == 1 else many or one + 's'}"


def sentence(text):
    text = text.rstrip(" .,;:-")
    return f"{text[:1].upper()}{text[1:]}." if text else ""


def _clauses(text):
    """Split into [separator, clause] pairs at clause boundaries."""
    parts = re.split(r"(;\s|:\s|\.\s)", text)
    return list(zip([""] + parts[1::2], parts[0::2]))


def _first_words(text, limit=REASON_WORDS):
    return " ".join(text.split()[:limit]).rstrip(" .,;:-")


def label_of(item, run_ids):
    chore = item.get("chore")
    name = "session" if chore == "schedule" else chore or item.get("title") or "a run"
    return to_speech(name, run_ids)


def rejection_reason(item, run_ids):
    """The first clause of the record's own reason, at most 14 words."""
    text = str(item.get("text") or "")
    # With no failing stage the first clause only says that; the reason follows it.
    match = re.match(r"rejected with no gate stage failing; recorded reason: (.*)", text, re.DOTALL)
    if match and match.group(1).strip() != "(none recorded)":
        text = match.group(1)
    clauses = _clauses(to_speech(text, run_ids))
    return _first_words(clauses[0][1]) or "no reason recorded"


def short_text(item, run_ids):
    """Whole leading clauses up to 14 words."""
    out = ""
    for separator, clause in _clauses(to_speech(item.get("text"), run_ids)):
        candidate = out + separator + clause
        if out and len(candidate.split()) > REASON_WORDS:
            break
        out = candidate
    return _first_words(out)


def spoken_item(item, run_ids, reason=None, detail=True):
    label = label_of(item, run_ids)
    if not detail:
        return sentence(label)
    body = reason if reason is not None else short_text(item, run_ids)
    if body.lower().startswith(label.lower()):
        return sentence(body)
    return sentence(f"{label}: {body}" if body else label)


def chain_line(report):
    if chain_ok(report):
        return "The integrity chain is verified."
    clauses = _clauses(to_speech(chain_of(report).get("problem"), run_ids_of(report)))
    problem = _first_words(clauses[0][1])
    return " ".join(filter(None, [
        "The integrity chain is NOT verified.",
        sentence(problem),
        "This briefing cannot be trusted.",
    ]))


# ---- the script ------------------------------------------------------------


def opening(report):
    runs = count(report, "runs")
    parts = []
    if count(report, "accepted"):
        parts.append(f"{number_words(count(report, 'accepted'))} accepted")
    if count(report, "rejected"):
        parts.append(plural(count(report, "rejected"), "rejection"))
    if count(report, "skipped"):
        parts.append(f"{number_words(count(report, 'skipped'))} skipped")
    if count(report, "failed"):
        parts.append(plural(count(report, "failed"), "failed run"))
    if count(report, "incomplete"):
        parts.append(plural(count(report, "incomplete"), "incomplete run"))
    if runs == 0:
        head = "Good morning. There were no runs recorded"
    else:
        head = f"Good morning. There {'was' if runs == 1 else 'were'} {plural(runs, 'run')}"
    return sentence(f"{head}: {', '.join(parts)}" if parts else head)


def _listing(header, total, items, shown, render):
    lines = [header] + [render(i) for i in items[:shown]]
    left = total - min(shown, len(items))
    if left > 0:
        lines.append(f"And {number_words(left)} more.")
    return " ".join(lines)


def _compose(report, run_ids, limits, detail):
    out = [opening(report)]

    human = section(report, "needsHuman")
    if human:
        header = f"{sentence(plural(len(human), 'item'))[:-1]} {'needs' if len(human) == 1 else 'need'} a human."
        out.append(_listing(header, len(human), human, limits["needsHuman"],
                            lambda i: spoken_item(i, run_ids, detail=detail["needsHuman"])))

    rejected = section(report, "rejected")
    total = max(count(report, "rejected"), len(rejected))
    if total:
        header = f"{sentence(plural(total, 'run'))[:-1]} {'was' if total == 1 else 'were'} rejected."
        out.append(_listing(header, total, rejected, limits["rejected"],
                            lambda i: spoken_item(i, run_ids, reason=rejection_reason(i, run_ids))))

    wrong = section(report, "wentWrong")
    if wrong:
        header = f"{sentence(plural(len(wrong), 'thing'))[:-1]} went wrong."
        out.append(_listing(header, len(wrong), wrong, limits["wentWrong"],
                            lambda i: spoken_item(i, run_ids, detail=detail["wentWrong"])))

    changed = section(report, "changed")
    total = max(count(report, "accepted"), len(changed))
    if total:
        header = f"{sentence(plural(total, 'change'))[:-1]} {'was' if total == 1 else 'were'} accepted."
        out.append(_listing(
            header, total, changed, limits["changed"],
            lambda i: spoken_item(i, run_ids, reason=_first_words(to_speech(i.get("title"), run_ids)),
                                  detail=detail["changed"])))

    quiet = not (human or rejected or wrong or count(report, "rejected")
                 or count(report, "failed") or count(report, "incomplete"))
    if quiet and chain_ok(report) and count(report, "runs") > 0:
        out.append("Nothing needs your attention.")

    out.append(chain_line(report))
    return " ".join(out)


def build_briefing(report):
    run_ids = run_ids_of(report)
    names = ("needsHuman", "rejected", "wentWrong", "changed")
    limits = {name: len(section(report, name)) for name in names}
    detail = {name: True for name in names}

    def fits():
        return len(_compose(report, run_ids, limits, detail).split()) <= MAX_WORDS

    def shrink(name):
        while limits[name] > 1 and not fits():
            limits[name] -= 1

    def drop_detail(name):
        if not fits():
            detail[name] = False

    # Lowest priority first. The ran list is never spoken at all.
    drop_detail("changed")
    shrink("changed")
    shrink("wentWrong")
    shrink("needsHuman")
    shrink("rejected")
    drop_detail("wentWrong")
    drop_detail("needsHuman")

    text = _compose(report, run_ids, limits, detail)
    assert text.isascii()
    return text


def main(argv=None):
    parser = argparse.ArgumentParser(description="Print the spoken morning briefing.")
    parser.add_argument("--in", dest="path", required=True, help="report JSON file")
    args = parser.parse_args(argv)
    try:
        with open(args.path, encoding="utf-8-sig") as handle:
            report = json.load(handle)
        if not isinstance(report, dict):
            raise ValueError("not a JSON object")
    except (OSError, ValueError) as error:
        print(f"cannot read report: {error}", file=sys.stderr)
        return 1
    print(build_briefing(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
