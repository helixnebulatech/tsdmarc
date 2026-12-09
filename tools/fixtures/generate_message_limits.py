"""Generate the differential corpus of mailsuite's check_message_limits().

For random messages built from lines that exercise the feed parser
(boundaries, delivery-status blocks, message/* bodies, digests, header
defects, folded and address headers, CR line endings, a partial last line),
finds with mailsuite 2.3.7 (installed in .venv) the smallest value of each
limit that the message passes. tsdmarc's checkMessageLimits() must pass at
that value and raise MessageLimitExceeded naming the limit one below it.
Writes packages/tsdmarc/src/utils/__fixtures__/message-limits/cases.json.
Run with:

    .venv/bin/python tools/fixtures/generate_message_limits.py
"""

from __future__ import annotations

import json
import random
from pathlib import Path

from mailsuite.utils import MessageLimitExceeded, check_message_limits

ROOT = Path(__file__).resolve().parents[2]
TARGET = (
    ROOT
    / "packages"
    / "tsdmarc"
    / "src"
    / "utils"
    / "__fixtures__"
    / "message-limits"
    / "cases.json"
)

LIMITS = (
    "max_parts",
    "max_depth",
    "max_boundary_tests",
    "max_header_field_length",
    "max_header_lines",
    "max_address_header_chars",
)

LINES = [
    "",
    "",
    "",
    "--A",
    "--A--",
    "--B",
    "--B--",
    "--A----",
    "--A ",
    "--B\t",
    "--",
    "Content-Type: multipart/mixed; boundary=A",
    "Content-Type: multipart/mixed; boundary=B",
    'Content-Type: multipart/mixed; boundary="A--"',
    "Content-Type: multipart/mixed",
    "Content-Type: message/delivery-status",
    "Content-Type: message/rfc822",
    "Content-Type: multipart/digest; boundary=B",
    "Content-Type: text/plain",
    "X: y",
    " cont",
    "\tcont",
    "zz",
    "From x",
    ":x",
    "To: a@example.com, b@example.com",
    "From: Someone <someone@example.com>",
    "Cc: g: c@example.com, d@example.com;",
    "Sender: s@example.com",
    "Subject: " + "s" * 40,
    "X-Long: " + "l" * 120,
]
ENDINGS = ["\n", "\n", "\n", "\r\n", "\r"]


def _message(rng: random.Random) -> str:
    ending = rng.choice(ENDINGS)
    lines = [rng.choice(LINES) for _ in range(rng.randint(3, 40))]
    text = ending.join(lines)
    if rng.random() < 0.5:
        text += ending
    return text


def _passes(message: str, name: str, value: int) -> bool:
    try:
        check_message_limits(message, **{name: value})
    except MessageLimitExceeded:
        return False
    return True


def _smallest(message: str, name: str) -> int:
    """The smallest value of the limit that the message passes."""
    high = 1
    while not _passes(message, name, high):
        high *= 2
    low = high // 2 + 1 if high > 1 else 1
    while low < high:
        middle = (low + high) // 2
        if _passes(message, name, middle):
            high = middle
        else:
            low = middle + 1
    return high


def main() -> int:
    rng = random.Random(2_3_7)
    cases = []
    for _ in range(400):
        message = _message(rng)
        cases.append(
            {
                "message": message,
                "limits": {name: _smallest(message, name) for name in LIMITS},
            }
        )
    TARGET.parent.mkdir(parents=True, exist_ok=True)
    TARGET.write_text(
        json.dumps(cases, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )
    print(f"wrote {len(cases)} cases to {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
