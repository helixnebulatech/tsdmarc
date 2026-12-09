"""Generate mail-parser's output for tsdmarc's differential corpus.

For every message in packages/tsdmarc/src/utils/__fixtures__/mailparser/
corpus.json (collected from mail-parser's own test suite by
``capture_mailparser_inputs.py``), runs ``mailparser.parse_from_string()``
with the mail-parser installed in .venv and stores, next to the input,
``json.loads(mail_json)`` and ``json.loads(headers_json)``, or the error
it raised. ``mailparser/corpus.test.ts`` compares tsdmarc's ``MailParser``
with them.

    .venv/bin/python -I tools/fixtures/generate_mailparser.py
"""

from __future__ import annotations

import json
import logging
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CORPUS = (
    ROOT / "packages" / "tsdmarc" / "src" / "utils" / "__fixtures__" / "mailparser" / "corpus.json"
)


def _run(text: str) -> dict:
    import mailparser

    try:
        parsed = mailparser.parse_from_string(text)
        mail = json.loads(parsed.mail_json)
        headers = json.loads(parsed.headers_json)
    except Exception as error:  # noqa: BLE001 - the error is the expectation
        return {"error": {"type": type(error).__name__, "message": str(error)}}
    # Sets are serialized in hash order; sort them for stable fixtures.
    for key in ("to_domains", "defects_categories"):
        if isinstance(mail.get(key), list):
            mail[key] = sorted(mail[key])
    return {"result": {"mail": mail, "headers": headers}}


def main() -> int:
    from importlib.metadata import version

    logging.getLogger("mailparser").setLevel(logging.CRITICAL)
    entries = json.loads(CORPUS.read_text(encoding="utf-8"))
    if isinstance(entries, dict):
        entries = entries["entries"]
    corpus = [
        {"origin": entry["origin"], "input": entry["input"], **_run(entry["input"])}
        for entry in entries
    ]
    # One entry per line: the corpus is large, and a regeneration's diff
    # stays readable per message.
    lines = [
        json.dumps(entry, ensure_ascii=False, sort_keys=True) for entry in corpus
    ]
    CORPUS.write_text(
        f'{{"mail-parser": {json.dumps(version("mail-parser"))}, "entries": [\n'
        + ",\n".join(lines)
        + "\n]}\n",
        encoding="utf-8",
    )
    print(f"wrote {len(corpus)} entries to {CORPUS}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
