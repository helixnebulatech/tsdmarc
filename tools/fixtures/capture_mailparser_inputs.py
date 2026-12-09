"""Collect the messages mail-parser's own test suite parses.

Runs the test suite of a mail-parser checkout under pytest with a plugin
that records every message given to ``MailParser.from_string()`` and
``MailParser.from_bytes()`` (the latter decoded from UTF-8 with
replacement, as parsedmarc decodes an email before parsing it), and writes
them as the inputs of tsdmarc's differential corpus:
packages/tsdmarc/src/utils/__fixtures__/mailparser/corpus.json.
``generate_mailparser.py`` then fills in mail-parser's output for each.

Skipped, because parsedmarc never gives mail-parser such text: messages
longer than 4,000 characters (the performance tests) and messages holding
lone surrogates (only a ``str`` built by hand has them).

The checkout must be the tag tsdmarc ports, in a virtual environment with
that mail-parser, its ``outlook`` extra, pytest and pytest-mock (not .venv,
which has no pytest). The whole suite must pass: a failed test or fixture
may never have reached the parser, so the corpus is then left unchanged::

    git -C upstream/mail-parser worktree add --detach /tmp/mp 4.14.0
    uv venv /tmp/mpvenv -p 3.14
    uv pip install -p /tmp/mpvenv/bin/python "/tmp/mp[outlook]" pytest pytest-mock
    /tmp/mpvenv/bin/python tools/fixtures/capture_mailparser_inputs.py /tmp/mp
    .venv/bin/python -I tools/fixtures/generate_mailparser.py
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CORPUS = (
    ROOT / "packages" / "tsdmarc" / "src" / "utils" / "__fixtures__" / "mailparser" / "corpus.json"
)
MAX_LENGTH = 4000
SURROGATES = re.compile("[\ud800-\udfff]")

PLUGIN = '''
import json, os
import mailparser.core as core

_seen = {}
_from_string = core.MailParser.from_string.__func__
_from_bytes = core.MailParser.from_bytes.__func__


def _record(text, kind):
    if isinstance(text, str) and text not in _seen:
        # "<node id> (setup|call|teardown)"; a node id can hold spaces.
        test = os.environ.get("PYTEST_CURRENT_TEST", "? ?").rsplit(" ", 1)[0]
        _seen[text] = f"{kind}:{test}"


def from_string(cls, s):
    _record(s, "str")
    return _from_string(cls, s)


def from_bytes(cls, bt):
    try:
        _record(bytes(bt).decode("utf-8", "replace"), "bytes")
    except Exception:
        pass
    return _from_bytes(cls, bt)


core.MailParser.from_string = classmethod(from_string)
core.MailParser.from_bytes = classmethod(from_bytes)


def pytest_sessionfinish(session, exitstatus):
    with open(os.environ["MPCAP_OUT"], "w", encoding="utf-8") as f:
        json.dump([{"origin": o, "input": t} for t, o in _seen.items()], f)
'''


def main() -> int:
    checkout = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory() as directory:
        Path(directory, "mpcapture.py").write_text(PLUGIN, encoding="utf-8")
        output = Path(directory, "inputs.json")
        environment = {
            **os.environ,
            "PYTHONPATH": directory,
            "MPCAP_OUT": str(output),
        }
        completed = subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                "-q",
                "-o",
                "addopts=",
                "-p",
                "mpcapture",
                "-p",
                "no:cacheprovider",
                "tests",
            ],
            cwd=checkout,
            env=environment,
            check=False,
        )
        if completed.returncode != 0:
            # A test that failed (or a fixture that never ran) may not have
            # reached the parser: its messages would silently drop out.
            print(
                f"mail-parser's test suite failed (exit status {completed.returncode});"
                f" {CORPUS} is unchanged",
                file=sys.stderr,
            )
            return 1
        captured = json.loads(output.read_text(encoding="utf-8"))
    inputs = [
        entry
        for entry in captured
        if len(entry["input"]) <= MAX_LENGTH and not SURROGATES.search(entry["input"])
    ]
    CORPUS.parent.mkdir(parents=True, exist_ok=True)
    CORPUS.write_text(
        json.dumps(inputs, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )
    print(f"captured {len(inputs)} of {len(captured)} messages to {CORPUS}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
