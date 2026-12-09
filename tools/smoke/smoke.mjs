// Smoke test of the built packages: import everything, parse every sample
// offline and compare with parsedmarc's output (fixtures/), as a consumer
// would, under whichever runtime executes this file.
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const packages = [
  'tsdmarc',
  '@tsdmarc/cli',
  '@tsdmarc/elasticsearch',
  '@tsdmarc/gmail',
  '@tsdmarc/imap',
  '@tsdmarc/ipinfo-lite',
  '@tsdmarc/kafka',
  '@tsdmarc/loganalytics',
  '@tsdmarc/msgraph',
  '@tsdmarc/opensearch',
  '@tsdmarc/postgres',
  '@tsdmarc/s3',
  '@tsdmarc/smtp',
];
for (const name of packages) {
  const module = await import(name);
  assert.ok(Object.keys(module).length > 0, `${name} exports nothing`);
}

const tsdmarc = await import('tsdmarc');

// parse_timeout stops a worker stuck in CPU-bound code (Worker.terminate()
// differs between runtimes), and the attempts file's synchronous writes work.
const scratch = mkdtempSync(path.join(tmpdir(), 'tsdmarc-smoke-'));
try {
  const busyModule = path.join(scratch, 'busy.mjs');
  writeFileSync(
    busyModule,
    'export function busy(ms) { const end = Date.now() + ms; while (Date.now() < end) {} return ms; }',
  );
  const started = Date.now();
  const timed = [];
  for await (const result of tsdmarc.parallelMap(
    { module: busyModule, name: 'busy' },
    [60_000, 5],
    1,
    {
      parseTimeout: 0.5,
      timeoutResult: (job, seconds) => ['timed out', job, seconds],
    },
  )) {
    timed.push(result);
  }
  assert.deepEqual(timed, [['timed out', 60_000, 0.5], 5]);
  assert.ok(Date.now() - started < 30_000, 'parse_timeout did not stop the job');

  const attemptsPath = path.join(scratch, 'state', 'attempts.json');
  const store = new tsdmarc.AttemptStore(attemptsPath);
  assert.equal(store.record('k'), 1);
  assert.equal(new tsdmarc.AttemptStore(attemptsPath).count('k'), 1);
  store.clear('k');
  assert.equal(new tsdmarc.AttemptStore(attemptsPath).count('k'), 0);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

function walk(directory) {
  return readdirSync(directory).flatMap(entry => {
    const full = path.join(directory, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const csvWriters = {
  aggregate: tsdmarc.parsedAggregateReportsToCsv,
  failure: tsdmarc.parsedFailureReportsToCsv,
  smtp_tls: tsdmarc.parsedSmtpTlsReportsToCsv,
};

let checked = 0;
for (const sample of walk(path.join(root, 'samples')).sort()) {
  const relative = path.relative(path.join(root, 'samples'), sample);
  const fixture = JSON.parse(
    readFileSync(path.join(root, 'fixtures', `${relative}.json`), 'utf-8'),
  );
  let result;
  try {
    result = await tsdmarc.parseReportFile(sample, {
      alwaysUseLocalFiles: true,
      offline: true,
    });
  } catch (error) {
    assert.ok(fixture.error, `${relative}: unexpected ${error}`);
    assert.equal(error.name, fixture.error.type, `${relative}: error type`);
    checked += 1;
    continue;
  }
  assert.ok(!fixture.error, `${relative}: expected ${fixture.error?.type}`);
  assert.deepEqual(
    JSON.parse(JSON.stringify(tsdmarc.toSnakeCaseKeys(result))),
    fixture.result,
    `${relative}: parsed report differs from parsedmarc`,
  );
  assert.equal(
    csvWriters[result.reportType](result.report),
    fixture.csv,
    `${relative}: CSV differs from parsedmarc`,
  );
  checked += 1;
}
assert.ok(checked > 30, `only ${checked} samples checked`);
console.log(`ok: ${packages.length} packages imported, ${checked} samples match parsedmarc`);
