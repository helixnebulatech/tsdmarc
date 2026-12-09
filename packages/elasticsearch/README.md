# @tsdmarc/elasticsearch

Save tsdmarc reports to Elasticsearch. Port of parsedmarc's `elastic.py`, on the official v9 client ([`@elastic/elasticsearch`](https://www.npmjs.com/package/@elastic/elasticsearch)): same index names, documents, duplicate checks and migrations, so parsedmarc's Kibana and Grafana dashboards ([`dashboards/`](https://github.com/helixnebulatech/tsdmarc/tree/main/dashboards)) work unchanged.

## Install

```sh
npm install tsdmarc @tsdmarc/elasticsearch
```

`tsdmarc` is a peer dependency. Node.js 24 or later, Bun or Deno.

## Usage

```ts
import {
  AlreadySaved,
  getDefaultConnection,
  migrateIndexes,
  saveAggregateReportToElasticsearch,
  saveFailureReportToElasticsearch,
  saveSmtpTlsReportToElasticsearch,
  setDefaultConnection,
  setHosts,
} from '@tsdmarc/elasticsearch';
import { parseReportFile } from 'tsdmarc';

await setHosts('https://es.example.com:9200', {
  apiKey: process.env.ES_API_KEY,
});
await migrateIndexes({
  aggregateIndexes: ['dmarc_aggregate'],
  smtpTlsIndexes: ['smtp_tls'],
});

const saveOptions = { monthlyIndexes: true };
try {
  const parsed = await parseReportFile('report.xml.gz');
  if (parsed.reportType === 'aggregate') {
    await saveAggregateReportToElasticsearch(parsed.report, saveOptions);
  } else if (parsed.reportType === 'failure') {
    await saveFailureReportToElasticsearch(parsed.report, saveOptions);
  } else {
    await saveSmtpTlsReportToElasticsearch(parsed.report, saveOptions);
  }
} catch (error) {
  if (!(error instanceof AlreadySaved)) {
    throw error;
  }
} finally {
  await getDefaultConnection()?.close();
  setDefaultConnection(null);
}
```

`setHosts()` registers a module-wide default client that the other functions use, like parsedmarc's DSL connection. The save functions create the index if needed and throw `AlreadySaved` when the report is already stored.

### Several clusters

The default connection is module state, shared by everything in the process: a later `setHosts()` or `setDefaultConnection()` redirects the requests of saves still in progress. One connection at a time is supported that way. An application that writes to several clusters at once (one per tenant, say) creates a client per cluster with `createClient()`, which takes the same options as `setHosts()` but registers nothing, and passes it as `client`:

```ts
import {
  createClient,
  saveAggregateReportToElasticsearch,
} from '@tsdmarc/elasticsearch';

const tenantClient = await createClient('https://tenant-a.example.com:9200', {
  username: 'tsdmarc',
  password: process.env.TENANT_A_PASSWORD,
});
await saveAggregateReportToElasticsearch(report, { client: tenantClient });
await tenantClient.close();
```

`client` is accepted by the save functions, `createIndexes()` (fourth argument, `{ client }`) and `migrateIndexes()`. A client from anywhere else works too, with its own settings.

Documents go to `[indexPrefix]<base>[_indexSuffix]-YYYY-MM-DD` (or `-YYYY-MM` with `monthlyIndexes`), with `<base>` one of `dmarc_aggregate`, `dmarc_failure` and `smtp_tls`. Field names are snake_case, as in parsedmarc. Every document carries an `@timestamp`: the record's begin date for aggregate reports, the arrival date for failure reports and the begin date for SMTP TLS reports.

### Data streams

With `useDataStreams: true`, each report type goes to one data stream named like the index without the date (`[indexPrefix]<base>[_indexSuffix]`), and `monthlyIndexes` is ignored. The save functions put an index template named after the stream, whose `index_patterns` is the exact name, and create the stream; an optional `<stream>@custom` component template, which the template includes, is where an ILM policy or other settings go. tsdmarc puts its template again in every process, so edit the policy, not the template. Retention is up to you. Dated indexes saved before the switch stay where they are, and the duplicate search covers both. If an index or alias already holds a stream's name (such as an undated index from parsedmarc before 5.0.0), saving fails with `ElasticsearchError`.

## API

| Function | Description |
| --- | --- |
| `setHosts(hosts, options?)` | Create the client for one host or an array of hosts and register it as the default connection. Returns the client. |
| `createClient(hosts, options?)` | Create a client like `setHosts()` without registering it, to pass as `client` (see [Several clusters](#several-clusters)). |
| `saveAggregateReportToElasticsearch(report, options?)` | Save an aggregate report, one document per record. |
| `saveFailureReportToElasticsearch(report, options?)` | Save a failure report. `saveForensicReportToElasticsearch` is a backward-compatible alias. |
| `saveSmtpTlsReportToElasticsearch(report, options?)` | Save an SMTP TLS report. |
| `migrateIndexes(options?)` | Run parsedmarc's index migrations and backfills. Logs warnings instead of throwing. |
| `createIndexes(names, settings?, mappings?, { client }?)` | Create indexes that don't exist yet (default settings: 1 shard, 0 replicas). |
| `createDataStreams(names, settings?, mappings?, { client }?)` | Put the index template of each data stream and create the streams that don't exist yet (see [Data streams](#data-streams)). |
| `getDefaultConnection()` / `setDefaultConnection(client)` | Read or replace the registered client (`null` removes it). |
| `getServerless()` / `setServerless(value)` | Read or restore the `serverless` flag set by `setHosts()`. |
| `AlreadySaved`, `ElasticsearchError`, `BulkIndexError`, `ScanError` | Errors. |
| `DOCUMENT_MAPPINGS`, `BACKFILL` | The mappings parsedmarc's document classes declare, and the backfill queries/scripts `migrateIndexes()` submits. |

### `setHosts()` options

Hosts without a scheme get `https://` with `useSsl`, `http://` otherwise. Each host needs a port unless it uses `https://` (default 443).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `useSsl` | `boolean` | `false` | Scheme for hosts given without one, and turns on the TLS options below. |
| `sslCertPath` | `string \| null` | `null` | Path to the CA certificate chain (with `useSsl`). |
| `skipCertificateVerification` | `boolean` | `false` | Skip certificate verification (with `useSsl`). |
| `username` | `string \| null` | `null` | Basic auth user name (used only with `password`). |
| `password` | `string \| null` | `null` | Basic auth password. |
| `apiKey` | `string \| null` | `null` | Base64-encoded API key. Cannot be combined with `username`/`password`. |
| `timeout` | `number` | `60` | Request timeout in seconds. |
| `serverless` | `boolean` | `false` | Elastic Cloud Serverless: `createIndexes()` drops `number_of_shards`/`number_of_replicas`, which Serverless rejects. |
| `compatibleWith` | `8 \| 9 \| null` | `8` | REST API compatibility version in the `Accept`/`Content-Type` headers. `null` keeps the client's own headers. |

### Save options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `indexSuffix` | `string \| null` | — | Appended to the index name as `_<suffix>`. |
| `indexPrefix` | `string \| null` | — | Prepended to the index name as is. |
| `monthlyIndexes` | `boolean \| null` | `false` | Monthly indexes instead of daily ones (ignored with `useDataStreams`). |
| `useDataStreams` | `boolean` | `false` | Save to a data stream instead of dated indexes (see [Data streams](#data-streams)). |
| `numberOfShards` | `number` | `1` | Shards for a new index. |
| `numberOfReplicas` | `number` | `0` | Replicas for a new index. |
| `maxIndexesPerReport` | `number` | `31` | Most indexes one aggregate report may spread over; later records go to its first index. `0` removes the limit. tsdmarc only. |
| `client` | `Client \| null` | default connection | The Elasticsearch client to use (see [Several clusters](#several-clusters)). |

### `migrateIndexes()` options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `aggregateIndexes` | `string[] \| null` | — | Aggregate index names, backfilled as `name*`. |
| `failureIndexes` | `string[] \| null` | — | Accepted for API compatibility; unused. |
| `smtpTlsIndexes` | `string[] \| null` | — | SMTP TLS index names, backfilled as `name*`. |
| `legacyFoIndexes` | `string[] \| null` | — | Exact index names to check for the pre-5.0.0 `published_policy.fo` `long` mapping. |
| `client` | `Client \| null` | default connection | The client to use. |

## Field mappings

As in parsedmarc 11.2.2 and later, the save functions create indexes and data stream templates with date detection off and the date fields declared (`date_range`, `date_begin`, `date_end`, `arrival_date`, `@timestamp` and `sample.date`), so a report can't make a text field such as `report_id` a date and block every later report for that index. `message_count` and `original_timespan_seconds` are `long` fields of the aggregate documents. In failure reports, only these sample headers are indexed: `authentication-results`, `auto-submitted`, `cc`, `content-transfer-encoding`, `content-type`, `date`, `from`, `in-reply-to`, `message-id`, `mime-version`, `received`, `references`, `reply-to`, `return-path`, `subject`, `thread-index`, `thread-topic`, `to`, `x-auto-response-suppress`, `x-exclaimer-md-config`, `x-linkedin-fe`, `x-mailer`, `x-ms-exchange-generated-message-source`, `x-ms-exchange-inbox-rules-loop`, `x-ms-exchange-parent-message-id`, `x-ms-exchange-transport-fromentityheader`, `x-ms-has-attach`, `x-ms-tnef-correlator` and `x-onpremexternalip`. Every header is still kept in `_source` under its lower-cased name, with any `.` replaced by `_`, except a `From`, `To` or `Reply-To` header that holds no address, which is left out of the document. To make another header searchable, declare it under `sample.headers.properties` as `text` with a `keyword` sub-field: in the `dmarc_failure@custom` component template for a data stream, or in an index template whose `index_patterns` match the dated indexes (`dmarc_failure-*`). Either applies only to indexes created after it. Indexes created by earlier releases keep their mappings. The data stream template is put again by every process before its first save to the stream, so after upgrading an existing stream's next backing index after a rollover gets these mappings too.

## Elasticsearch 8 and 9

This package uses the v9 client, while parsedmarc pins the v8 Python client. The v9 client asks for `compatible-with=9` in its `Accept`/`Content-Type` headers, and Elasticsearch 8 rejects that. `setHosts()` therefore sends `compatible-with=8` by default, which is what parsedmarc's v8 client sends: Elasticsearch 8 accepts it, and Elasticsearch 9 serves it through REST API compatibility. Pass `compatibleWith: 9` to use version 9 semantics on a 9.x cluster, or `null` to keep the client's own headers.

## CLI

With [`@tsdmarc/cli`](https://github.com/helixnebulatech/tsdmarc/tree/main/packages/cli#readme), use the `[elasticsearch]` section of the configuration file (the same as parsedmarc's): `hosts`, `user`, `password`, `api_key`, `ssl`, `cert_path`, `skip_certificate_verification`, `timeout`, `index_suffix`, `index_prefix`, `monthly_indexes`, `number_of_shards`, `number_of_replicas` and `serverless`.

## Notes

Differences from parsedmarc (full list in [architecture/README.md](https://github.com/helixnebulatech/tsdmarc/blob/main/architecture/README.md#differences-from-parsedmarc)):

- Uses the v9 client (parsedmarc pins `<9`), with `compatible-with=8` headers by default (see above).
- Functions are `async` and take an options object.
- The JavaScript client sends `/_bulk` as POST where the Python client uses PUT; servers accept both. The legacy-index migration uses a port of the Python `reindex()` helper (scroll + bulk).
- `setHosts()` replaces the default connection without closing the previous client, like the Python DSL registry. On shutdown, call `await getDefaultConnection()?.close()` and `setDefaultConnection(null)`.
- Error messages that include an SDK error carry the JavaScript client's message.
- Like parsedmarc, `createIndexes()` installs no mappings unless it is given some; the save functions pass the [field mappings](#field-mappings). Neither installs `DOCUMENT_MAPPINGS`.
- Data stream templates' description names tsdmarc. A data stream created by another writer between the checks, or an alias holding the name, is told apart from a name collision.
- One aggregate report spreads over at most 31 dated indexes, as in parsedmarc 11.2.2: the later records go to the report's first index with their own dates, and one warning names how many. The limit is the `maxIndexesPerReport` option (`0` removes it), which parsedmarc doesn't have.

---

Part of [tsdmarc](https://github.com/helixnebulatech/tsdmarc#readme), a TypeScript port of [parsedmarc](https://github.com/domainaware/parsedmarc). Licensed under Apache-2.0.

Created by [HelixNebula](https://helixnebula.tech).
