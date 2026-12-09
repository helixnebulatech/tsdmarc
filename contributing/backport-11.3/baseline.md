# Baseline failures on the base commit (before any area work)

All expected; each area makes its own pass:

- core `aggregate.test.ts`, `report-file.fixtures.test.ts`: `aggregate/invalid_xml.xml` (area A: scalarized mixed content → `header_from: bad`).
- core `smtp-tls.test.ts`, `report-file.fixtures.test.ts`, cli `e2e.test.ts`: `smtp_tls/rfc8460.json` (area A: `mx-host`).
- core `report-email.test.ts`: `unparseable-date`, `attachment-malformed-xml`, `attachment-invalid-json` (area B: new error classes/messages).
- core `failure.test.ts`: `case.bad-arrival-date` (area B: `Invalid Arrival-Date`).
- core `utils/email.fixtures.test.ts`: `case.encoded-subject`, `failure_DMARC_Failure_Report_for_domain.de…` (area B: mail-parser 4.9.0 header decoding defects).
- cli `e2e.test.ts` aggregate JSON/CSV (areas A/E).
- elasticsearch/opensearch `parity.test.ts`, `wire.test.ts`: `invalid_xml`, `rfc8460` (area A) and `borschow.com` (new IPinfo MMDB gives `as_name` `JSC "TIMEWEB"`; the core fixture test passes, so find where these packages get their MMDB/expected data — area D).
- core `utils/py-codecs.test.ts` "decodes 30 MB … quickly": timing-only, flaky under load.
