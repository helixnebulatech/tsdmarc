# Reference fixtures

`fixtures/` holds parsedmarc's own output for every file in `samples/`, used by the tests to check that tsdmarc produces the same content.

Regenerate them after porting a new parsedmarc version:

```bash
uv venv .venv -p python3.14
uv pip install -p .venv/bin/python "./upstream/parsedmarc[all,postgresql]" ./upstream/mailsuite "mail-parser==4.14.0"
pnpm fixtures
```

mail-parser is pinned to the version tsdmarc ports (`src/utils/mailparser/`): a newer one changes parsed samples.

Parsing runs offline with the bundled files only, and with `TZ=UTC`, so the output is deterministic.

The other `generate_*.py` scripts write the differential corpora next to the modules they test; each one's docstring says how to run it. The mail-parser corpus (`packages/tsdmarc/src/utils/__fixtures__/mailparser/corpus.json`) takes two steps: `capture_mailparser_inputs.py` collects the messages mail-parser's own test suite parses (it needs a checkout of the ported tag, pytest, pytest-mock and mail-parser's `outlook` extra, and stops without writing when that test suite fails; see its docstring), then `generate_mailparser.py` fills in mail-parser's output with `.venv`.
