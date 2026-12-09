// Port of parsedmarc/elastic.py.
//
// parsedmarc builds documents with elasticsearch.dsl classes and saves them
// through the DSL's global `default` connection. Here the documents are
// plain objects cleaned and serialized like the DSL does (see ./dsl and
// ./documents), and the client registered by setHosts() plays the part of
// the `default` connection.

import { readFile } from 'node:fs/promises';

import {
  Client,
  type ClientOptions,
  errors,
  type estypes,
  Serializer,
} from '@elastic/elasticsearch';
import {
  AGGREGATE_REPORT_DOC,
  FAILURE_REPORT_DOC,
  INDEX_MAPPINGS,
  SMTP_TLS_REPORT_DOC,
} from '@tsdmarc/search-common/documents';
import {
  andQueries,
  appendTo,
  dataStreamMapping,
  integerOrNull,
  ipOrNull,
  serializeDocument,
  textValue,
  TIMESTAMP_FIELD,
  type DocumentSchema,
  type IndexMapping,
  type Query,
} from '@tsdmarc/search-common/dsl';
import {
  errorMessage,
  getKey,
  isDateError,
  KeyError,
  markLongIntegers,
  restoreLongIntegers,
  setOwn,
  ValueError,
} from '@tsdmarc/search-common/python';
import {
  AGGREGATE_RECORD_FIELDS,
  findStoredRecords,
} from '@tsdmarc/search-common/resume';
import {
  humanTimestampToDatetime,
  InvalidFailureReport,
  logger,
  pyRepr,
  pyStr,
  rawJsonIntegers,
  redactUrlCredentials,
  sanitizeForLog,
  type AggregateRecord,
  type AggregateReport,
  type FailureReport,
  type PyDateTime,
  type SMTPTLSReport,
} from 'tsdmarc';

import { reindex } from './reindex';

/** Raised when an Elasticsearch error occurs. */
export class ElasticsearchError extends Error {
  override name = 'ElasticsearchError';
}

/** Raised when a report to be saved matches an existing report. */
export class AlreadySaved extends Error {
  override name = 'AlreadySaved';
}

const MS_PER_SECOND = 1000;
const DEFAULT_MAX_INDEXES_PER_REPORT = 31;
const DEFAULT_TIMEOUT_SECONDS = 60;
const DEFAULT_COMPATIBLE_WITH = 8;

// Mirror of the `serverless` flag passed to setHosts(); consulted by
// createIndexes() to strip settings Elastic Cloud Serverless rejects. Module
// state, like the single `default` connection it accompanies.
let serverless = false;
let defaultConnection: Client | null = null;

interface ClientSettings {
  readonly serverless: boolean;
  // Headers for bulk (NDJSON) requests when the client's REST API
  // compatibility headers are overridden.
  readonly bulkHeaders: Record<string, string> | undefined;
}

// What createClient() built each client with, for the requests that need it
// (a client passed as `client` carries its own settings this way).
const clientSettings = new WeakMap<Client, ClientSettings>();

// Index settings rejected by Elastic Cloud Serverless with HTTP 400. Other
// settings (e.g. `refresh_interval`) are accepted and pass through.
const SERVERLESS_REJECTED_SETTINGS: ReadonlySet<string> = new Set([
  'number_of_shards',
  'number_of_replicas',
]);

// Priority of the index template createDataStreams() installs.
// Elasticsearch's built-in templates have priority 100 and Fleet's
// integration templates up to 200, and its documentation recommends a
// priority higher than 500 for custom templates whose patterns overlap them.
// The template's `index_patterns` is the exact stream name, so an overlap is
// unlikely in the first place.
const DATA_STREAM_TEMPLATE_PRIORITY = 501;

interface DataStreamState {
  /**
   * The template each stream was set up with, by stream name, so each one
   * costs its API calls once per client rather than once per saved
   * document, and again when the template changes (other settings or
   * mappings). parsedmarc keeps one set of names per process and clears it
   * in set_hosts(); a client from setHosts() or createClient() starts
   * empty here. Forgetting an entry is always safe: it only repeats
   * idempotent calls.
   */
  readonly ready: Map<string, string>;
  /** Set-ups in progress, so concurrent saves to a new stream share one. */
  readonly pending: Map<string, Promise<void>>;
}

const dataStreamStates = new WeakMap<Client, DataStreamState>();

// Guard query for the dkim_results_combined/spf_results_combined backfill
// (see migrateIndexes()). Matches only documents that have at least one DKIM
// or SPF auth result and are missing the corresponding combined field. Empty
// arrays are invisible to `exists`, so documents with zero DKIM/SPF results
// are skipped, and the query is idempotent: a backfilled document no longer
// matches. Each result is matched on an OR of its `domain`/`result`
// subfields as defense in depth (an empty string indexes no tokens and is
// invisible to `exists`).
const COMBINED_BACKFILL_QUERY: Query = {
  bool: {
    minimum_should_match: 1,
    should: [
      {
        bool: {
          must: [
            {
              bool: {
                minimum_should_match: 1,
                should: [
                  { exists: { field: 'dkim_results.domain' } },
                  { exists: { field: 'dkim_results.result' } },
                ],
              },
            },
          ],
          must_not: [{ exists: { field: 'dkim_results_combined' } }],
        },
      },
      {
        bool: {
          must: [
            {
              bool: {
                minimum_should_match: 1,
                should: [
                  { exists: { field: 'spf_results.domain' } },
                  { exists: { field: 'spf_results.result' } },
                ],
              },
            },
          ],
          must_not: [{ exists: { field: 'spf_results_combined' } }],
        },
      },
    ],
  },
};

// Painless script that (re)derives dkim_results_combined/spf_results_combined
// from dkim_results/spf_results, in the format saveAggregateReportToElasticsearch()
// writes: "{selector} / {domain} / {result}" per DKIM result and
// "{scope} / {domain} / {result}" per SPF result.
const COMBINED_BACKFILL_SCRIPT = [
  'List dk = new ArrayList(); ',
  'def dr = ctx._source.dkim_results; ',
  'if (dr != null) { ',
  'if (!(dr instanceof List)) { dr = [dr]; } ',
  'for (e in dr) { ',
  'if (e == null) { continue; } ',
  'def sel = e.selector != null ? e.selector : "none"; ',
  'def dom = e.domain != null ? e.domain : "none"; ',
  'def res = e.result != null ? e.result : "none"; ',
  'dk.add(sel + " / " + dom + " / " + res); ',
  '} } ',
  'ctx._source.dkim_results_combined = dk; ',
  'List sp = new ArrayList(); ',
  'def sr = ctx._source.spf_results; ',
  'if (sr != null) { ',
  'if (!(sr instanceof List)) { sr = [sr]; } ',
  'for (e in sr) { ',
  'if (e == null) { continue; } ',
  'def sc = e.scope != null ? e.scope : "mfrom"; ',
  'def dom = e.domain != null ? e.domain : "none"; ',
  'def res = e.result != null ? e.result : (e.results != null ? e.results : "none"); ',
  'sp.add(sc + " / " + dom + " / " + res); ',
  '} } ',
  'ctx._source.spf_results_combined = sp;',
].join('');

// Guard query for the policies_combined/failure_details_combined backfill
// (see migrateIndexes()), on the same principles as COMBINED_BACKFILL_QUERY.
const SMTP_TLS_COMBINED_BACKFILL_QUERY: Query = {
  bool: {
    minimum_should_match: 1,
    should: [
      {
        bool: {
          must: [
            {
              bool: {
                minimum_should_match: 1,
                should: [
                  { exists: { field: 'policies.policy_domain' } },
                  { exists: { field: 'policies.policy_type' } },
                ],
              },
            },
          ],
          must_not: [{ exists: { field: 'policies_combined' } }],
        },
      },
      {
        bool: {
          must: [
            {
              bool: {
                minimum_should_match: 1,
                should: [
                  {
                    exists: { field: 'policies.failure_details.result_type' },
                  },
                  {
                    exists: {
                      field: 'policies.failure_details.sending_mta_ip',
                    },
                  },
                ],
              },
            },
          ],
          must_not: [{ exists: { field: 'failure_details_combined' } }],
        },
      },
    ],
  },
};

// Painless script that (re)derives policies_combined/failure_details_combined
// from policies/policies.failure_details, in the format
// saveSmtpTlsReportToElasticsearch() writes.
const SMTP_TLS_COMBINED_BACKFILL_SCRIPT = [
  'List pols = new ArrayList(); ',
  'List dets = new ArrayList(); ',
  'def ps = ctx._source.policies; ',
  'if (ps != null) { ',
  'if (!(ps instanceof List)) { ps = [ps]; } ',
  'for (p in ps) { ',
  'if (p == null) { continue; } ',
  'def dom = p.policy_domain != null ? p.policy_domain : "none"; ',
  'def typ = p.policy_type != null ? p.policy_type : "none"; ',
  'pols.add(dom + " / " + typ); ',
  'def fds = p.failure_details; ',
  'if (fds != null) { ',
  'if (!(fds instanceof List)) { fds = [fds]; } ',
  'for (f in fds) { ',
  'if (f == null) { continue; } ',
  'def rt = f.result_type != null ? f.result_type : "none"; ',
  'def smi = f.sending_mta_ip != null ? f.sending_mta_ip : "none"; ',
  'def ri = f.receiving_ip != null ? f.receiving_ip : "none"; ',
  'def rmh = f.receiving_mx_hostname != null ? f.receiving_mx_hostname : "none"; ',
  'dets.add(dom + " / " + typ + " / " + rt + " / " + smi + " / " + ri + " / " + rmh); ',
  '} } } } ',
  'ctx._source.policies_combined = pols; ',
  'ctx._source.failure_details_combined = dets;',
].join('');

/** The backfill queries and scripts migrateIndexes() submits. */
export const BACKFILL: {
  readonly aggregateQuery: Query;
  readonly aggregateScript: string;
  readonly smtpTlsQuery: Query;
  readonly smtpTlsScript: string;
} = {
  aggregateQuery: COMBINED_BACKFILL_QUERY,
  aggregateScript: COMBINED_BACKFILL_SCRIPT,
  smtpTlsQuery: SMTP_TLS_COMBINED_BACKFILL_QUERY,
  smtpTlsScript: SMTP_TLS_COMBINED_BACKFILL_SCRIPT,
};

export interface SetHostsOptions {
  /**
   * Scheme for hosts given without one (`https://` when true, `http://`
   * when false). Hosts that already carry a scheme are left unchanged.
   */
  useSsl?: boolean;
  /** Path to the CA certificate chain (used when `useSsl` is set). */
  sslCertPath?: string | null;
  /** Skip certificate verification (used when `useSsl` is set). */
  skipCertificateVerification?: boolean;
  username?: string | null;
  password?: string | null;
  /** The Base64-encoded API key. */
  apiKey?: string | null;
  /** Request timeout in seconds (default 60). */
  timeout?: number;
  /**
   * Target an Elastic Cloud Serverless project: createIndexes() then strips
   * `number_of_shards` / `number_of_replicas`, which Serverless rejects.
   */
  serverless?: boolean;
  /**
   * REST API compatibility version sent in the `Accept`/`Content-Type`
   * headers (default 8). The v9 client asks for `compatible-with=9`, which
   * Elasticsearch 8 rejects; `compatible-with=8` is what parsedmarc's v8
   * client sends and both Elasticsearch 8 and 9 accept it. `null` keeps the
   * client's own headers.
   */
  compatibleWith?: 8 | 9 | null;
}

const PORT_IN_AUTHORITY = /:\d+$/u;

/**
 * elastic_transport's url_to_node_config() check: a URL needs a scheme,
 * host and port; only `https` gets a default port (443).
 */
function checkNodeUrl(url: string): void {
  const invalid = new ValueError(
    "URL must include a 'scheme', 'host', and 'port' component (ie 'https://localhost:9200')",
  );
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // An unencoded `/` or `#` in a password is what makes a URL unparseable.
    throw new ValueError(
      `Could not parse URL ${pyRepr(redactUrlCredentials(url))}`,
    );
  }
  if (parsed.hostname === '') {
    throw invalid;
  }
  if (parsed.protocol === 'https:') {
    return;
  }
  // URL drops a port that equals the scheme default, so read the authority.
  const authority = url.split('://', 2)[1]?.split(/[/?#]/u, 1)[0] ?? '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const portPart = hostPort.startsWith('[')
    ? hostPort.slice(hostPort.indexOf(']') + 1)
    : hostPort;
  if (!PORT_IN_AUTHORITY.test(portPart)) {
    throw invalid;
  }
}

/**
 * Keeps integers beyond 2^53 exact in responses, as Python's JSON parser does:
 * the legacy migration writes back the documents it reads.
 */
class ExactIntegerSerializer extends Serializer {
  override deserialize<T = unknown>(json: string): T {
    const marked = markLongIntegers(json);
    const value = super.deserialize<T>(marked);
    return marked === json ? value : (restoreLongIntegers(value) as T);
  }
}

function compatibilityHeaders(version: number): Record<string, string> {
  return {
    accept: `application/vnd.elasticsearch+json; compatible-with=${version}`,
    'content-type': `application/vnd.elasticsearch+json; compatible-with=${version}`,
  };
}

/**
 * Creates an Elasticsearch client the way {@link setHosts} does, without
 * registering it as the default connection. Pass it as `client` to the save
 * functions, createIndexes() and migrateIndexes() to write to several
 * clusters from one process. Close it with `client.close()`.
 */
export async function createClient(
  hosts: string | string[],
  options: SetHostsOptions = {},
): Promise<Client> {
  const {
    useSsl = false,
    sslCertPath = null,
    skipCertificateVerification = false,
    username = null,
    password = null,
    apiKey = null,
    timeout = DEFAULT_TIMEOUT_SECONDS,
    compatibleWith = DEFAULT_COMPATIBLE_WITH,
  } = options;
  const hostList = Array.isArray(hosts) ? hosts : [hosts];
  const scheme = useSsl ? 'https://' : 'http://';
  const nodes = hostList.map(host =>
    host.includes('://') ? host : `${scheme}${host}`,
  );
  for (const node of nodes) {
    checkNodeUrl(node);
  }
  // elastic_transport's NodeConfig: a CA file (`ca_certs`) is a TLS option,
  // and TLS options on a non-https node raise.
  if (useSsl && sslCertPath) {
    for (const node of nodes) {
      if (new URL(node).protocol !== 'https:') {
        throw new ValueError("TLS options require scheme to be 'https'");
      }
    }
  }
  const clientOptions: ClientOptions = {
    nodes,
    requestTimeout: timeout * MS_PER_SECOND,
    Serializer: ExactIntegerSerializer,
  };
  if (useSsl) {
    clientOptions.tls = {
      rejectUnauthorized: !skipCertificateVerification,
      ...(sslCertPath ? { ca: await readFile(sslCertPath) } : {}),
    };
  }
  const basicAuth = Boolean(username && password);
  if (basicAuth && apiKey) {
    // elasticsearch-py's constructor rejects this combination.
    throw new ValueError(
      "Can only set one of 'api_key', 'basic_auth', and 'bearer_auth'",
    );
  }
  if (basicAuth && username && password) {
    clientOptions.auth = { username, password };
  }
  if (apiKey) {
    clientOptions.auth = { apiKey };
  }
  let bulkHeaders: Record<string, string> | undefined;
  if (compatibleWith !== null) {
    clientOptions.headers = compatibilityHeaders(compatibleWith);
    bulkHeaders = {
      'content-type': `application/vnd.elasticsearch+x-ndjson; compatible-with=${compatibleWith}`,
    };
  }
  const client = new Client(clientOptions);
  clientSettings.set(client, {
    serverless: options.serverless ?? false,
    bulkHeaders,
  });
  return client;
}

/**
 * Sets the Elasticsearch hosts to use, and registers the client as the
 * default connection the other functions use.
 *
 * A client registered by an earlier call is replaced but not closed, as in
 * parsedmarc (the DSL's connection registry only drops it): its owner may
 * still be using it or put it back (the CLI's configuration reload). Close
 * clients you no longer need with `client.close()`; on shutdown,
 * `await getDefaultConnection()?.close()` then `setDefaultConnection(null)`.
 *
 * @returns The registered client. Callers that need to close this exact
 * client later should hold on to it.
 */
export async function setHosts(
  hosts: string | string[],
  options: SetHostsOptions = {},
): Promise<Client> {
  const client = await createClient(hosts, options);
  serverless = options.serverless ?? false;
  defaultConnection = client;
  return client;
}

/**
 * The client registered as the `default` connection, or `null`. With
 * {@link setDefaultConnection}, lets a caller snapshot and restore the
 * module state setHosts() writes (the CLI's configuration reload).
 */
export function getDefaultConnection(): Client | null {
  return defaultConnection;
}

/** Register `client` as the `default` connection (`null` removes it). */
export function setDefaultConnection(client: Client | null): void {
  defaultConnection = client;
}

/** The `serverless` flag setHosts() recorded for createIndexes(). */
export function getServerless(): boolean {
  return serverless;
}

/** Restore the `serverless` flag (see {@link getDefaultConnection}). */
export function setServerless(value: boolean): void {
  serverless = value;
}

/** Selects the cluster a function writes to. */
export interface ConnectionOptions {
  /**
   * The client to use instead of the default connection setHosts()
   * registers, such as one from {@link createClient}. The default connection
   * is module state, shared by every caller in the process: an application
   * that writes to several clusters at once passes the client of each.
   */
  client?: Client | null;
}

/**
 * `client`, or the client registered by setHosts() (DSL
 * `connections.get_connection()`).
 */
function getConnection(client?: Client | null): Client {
  if (client) {
    return client;
  }
  if (defaultConnection === null) {
    throw new KeyError("There is no connection with alias 'default'.");
  }
  return defaultConnection;
}

async function indexExists(client: Client, name: string): Promise<boolean> {
  return await client.indices.exists({ index: name });
}

/**
 * Whether `error` is the cluster refusing to create an index that another
 * writer created after the exists check (concurrent saves to a new index).
 */
function isIndexAlreadyCreated(error: unknown): boolean {
  if (!(error instanceof errors.ResponseError)) {
    return false;
  }
  const body = error.meta.body as { error?: { type?: unknown } } | undefined;
  return body?.error?.type === 'resource_already_exists_exception';
}

/**
 * The `serverless` flag of `client` (createClient()), or the one setHosts()
 * recorded for the default connection.
 */
function isServerless(client?: Client | null): boolean {
  return client
    ? (clientSettings.get(client)?.serverless ?? false)
    : serverless;
}

/**
 * The index settings to send, adjusted for Serverless: there, the requested
 * settings minus `number_of_shards`/`number_of_replicas`, and no defaults at
 * all; otherwise a copy of the requested settings, or the defaults (one
 * shard, no replicas).
 */
function effectiveIndexSettings(
  settings: Record<string, unknown> | null,
  serverlessTarget: boolean,
): Record<string, unknown> {
  if (settings === null) {
    return serverlessTarget
      ? {}
      : { number_of_shards: 1, number_of_replicas: 0 };
  }
  if (serverlessTarget) {
    return Object.fromEntries(
      Object.entries(settings).filter(
        ([key]) => !SERVERLESS_REJECTED_SETTINGS.has(key),
      ),
    );
  }
  return { ...settings };
}

/**
 * Create Elasticsearch indexes that don't exist yet.
 *
 * @param settings Index settings (default: 1 shard, 0 replicas). In
 * Serverless mode, `number_of_shards`/`number_of_replicas` are filtered out
 * and the remaining keys are passed through; defaults are skipped entirely.
 * @param mappings Mappings for new indexes (default: none, as in parsedmarc).
 * @param options The cluster to use (default: the default connection).
 */
export async function createIndexes(
  names: string[],
  settings: Record<string, unknown> | null = null,
  mappings: IndexMapping | null = null,
  options: ConnectionOptions = {},
): Promise<void> {
  const effectiveSettings = effectiveIndexSettings(
    settings,
    isServerless(options.client),
  );

  for (const name of names) {
    try {
      // Deliberately no `nested` mappings: the shipped dashboards cannot
      // rebuild their detail tables on them, so the dynamic `object` mapping
      // is load-bearing (parsedmarc issue #169; see the *_combined fields).
      const client = getConnection(options.client);
      if (!(await indexExists(client, name))) {
        logger.debug(`Creating Elasticsearch index: ${name}`);
        try {
          await client.indices.create({
            index: name,
            ...(Object.keys(effectiveSettings).length > 0
              ? { settings: effectiveSettings }
              : {}),
            ...(mappings
              ? { mappings: mappings as estypes.MappingTypeMapping }
              : {}),
          });
        } catch (error) {
          // parsedmarc saves one report at a time; concurrent saves race
          // between the exists check and the create, and the loser would
          // fail its report halfway through its records.
          if (!isIndexAlreadyCreated(error)) {
            throw error;
          }
        }
      }
    } catch (error) {
      throw new ElasticsearchError(
        `Elasticsearch error: ${errorMessage(error)}`,
      );
    }
  }
}

function dataStreamState(client: Client): DataStreamState {
  let state = dataStreamStates.get(client);
  if (state === undefined) {
    state = { ready: new Map(), pending: new Map() };
    dataStreamStates.set(client, state);
  }
  return state;
}

/**
 * Whether `error` is the cluster refusing to look up a data stream by the
 * name of an alias (`illegal_argument_exception`, HTTP 400). The index
 * exists check then reports the name as taken, with a clearer message than
 * this error.
 */
function isAliasName(error: unknown): boolean {
  if (!(error instanceof errors.ResponseError) || error.statusCode !== 400) {
    return false;
  }
  const body = error.meta.body as { error?: { type?: unknown } } | undefined;
  return body?.error?.type === 'illegal_argument_exception';
}

/** Whether `error` is an HTTP 404 (elasticsearch-py's `NotFoundError`). */
function isNotFound(error: unknown): boolean {
  return error instanceof errors.ResponseError && error.statusCode === 404;
}

/**
 * Whether a data stream holds `name`. A missing name is a 404, but a name
 * held by a concrete index answers 200 with an empty list (Elasticsearch
 * 8.19), so look for the stream in the response.
 */
async function dataStreamExists(
  client: Client,
  name: string,
): Promise<boolean> {
  try {
    const response = await client.indices.getDataStream({ name });
    return (response.data_streams ?? []).some(stream => stream.name === name);
  } catch (error) {
    if (isNotFound(error) || isAliasName(error)) {
      return false;
    }
    throw error;
  }
}

async function setUpDataStream(
  client: Client,
  name: string,
  template: estypes.IndicesPutIndexTemplateRequest,
): Promise<void> {
  let collision = false;
  try {
    let streamExists = await dataStreamExists(client, name);
    // Checked before anything is written, so a name collision leaves no
    // template behind.
    if (!streamExists && (await indexExists(client, name))) {
      // Another writer may have created the stream between the two checks.
      streamExists = await dataStreamExists(client, name);
      collision = !streamExists;
    }
    if (!collision) {
      await client.indices.putIndexTemplate(template);
      if (!streamExists) {
        logger.debug(`Creating Elasticsearch data stream: ${name}`);
        try {
          await client.indices.createDataStream({ name });
        } catch (error) {
          // Concurrent saves race between the check and the create.
          if (!isIndexAlreadyCreated(error)) {
            throw error;
          }
        }
      }
    }
  } catch (error) {
    throw new ElasticsearchError(`Elasticsearch error: ${errorMessage(error)}`);
  }
  if (collision) {
    throw new ElasticsearchError(
      `Elasticsearch error: cannot create the data stream ${name}: ` +
        'an index or alias with that name already exists',
    );
  }
}

/**
 * Create Elasticsearch data streams and their index templates.
 *
 * For each name, puts an index template named after the stream whose
 * `index_patterns` is exactly that name (no wildcard, so it never applies to
 * the date-suffixed indexes written without data streams), and then creates
 * the data stream if it does not exist yet. The template composes an
 * optional `<name>@custom` component template, which is where an operator
 * attaches an ILM policy or other settings: the template is put again by
 * every process that writes to the stream, so edits made to it directly do
 * not last. Each name is set up once per client and template.
 *
 * @param settings Index settings for the stream's backing indices, adjusted
 * for Serverless like {@link createIndexes} does.
 * @param mappings Mappings for the backing indices, plus `@timestamp` as a
 * date (default: only `@timestamp`, as in parsedmarc). The save functions
 * pass the mappings they create dated indexes with.
 * @param options The cluster to use (default: the default connection).
 * @throws {ElasticsearchError} when a concrete index or alias already holds
 * one of the names, or the cluster returns an error. A name that fails is
 * not remembered, so the next save retries it.
 */
export async function createDataStreams(
  names: string[],
  settings: Record<string, unknown> | null = null,
  mappings: IndexMapping | null = null,
  options: ConnectionOptions = {},
): Promise<void> {
  const effectiveSettings = effectiveIndexSettings(
    settings,
    isServerless(options.client),
  );

  for (const name of names) {
    let client: Client;
    try {
      client = getConnection(options.client);
    } catch (error) {
      throw new ElasticsearchError(
        `Elasticsearch error: ${errorMessage(error)}`,
      );
    }
    const customTemplate = `${name}@custom`;
    const template: estypes.IndicesPutIndexTemplateRequest = {
      name,
      index_patterns: [name],
      data_stream: {},
      composed_of: [customTemplate],
      ignore_missing_component_templates: [customTemplate],
      priority: DATA_STREAM_TEMPLATE_PRIORITY,
      template: {
        settings: effectiveSettings,
        mappings: dataStreamMapping(mappings) as estypes.MappingTypeMapping,
      },
      _meta: {
        description:
          'Managed by tsdmarc, which overwrites it. Put customizations in ' +
          `${customTemplate}.`,
      },
    };
    const key = JSON.stringify(template);
    const state = dataStreamState(client);
    if (state.ready.get(name) === key) {
      continue;
    }
    let pending = state.pending.get(key);
    if (pending === undefined) {
      pending = setUpDataStream(client, name, template).finally(() => {
        state.pending.delete(key);
      });
      state.pending.set(key, pending);
    }
    await pending;
    state.ready.set(name, key);
  }
}

const LEGACY_FO_FIELD = 'published_policy.fo';
// The same field split into the object/leaf names a mapping body nests it
// under, so the mapping written below cannot drift from the field read.
const [LEGACY_FO_OBJECT = '', LEGACY_FO_LEAF = ''] = LEGACY_FO_FIELD.split('.');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The mapped type of `published_policy.fo` in an index, or `null` when the
 * index does not map it. Reads both the typeless (Elasticsearch 7+) response
 * and the Elasticsearch 6-era shape keyed by mapping type (`doc`).
 */
async function legacyFoFieldType(
  client: Client,
  index: string,
): Promise<string | null> {
  const response = (await client.indices.getFieldMapping({
    index,
    fields: [LEGACY_FO_FIELD],
  })) as Record<string, { mappings: Record<string, unknown> }>;
  const [firstIndex = ''] = Object.keys(response);
  let mappings: Record<string, unknown> = response[firstIndex]?.mappings ?? {};
  if (!(LEGACY_FO_FIELD in mappings)) {
    for (const typeName of ['doc', '_doc']) {
      const typed = mappings[typeName];
      if (isRecord(typed)) {
        mappings = typed;
        break;
      }
    }
  }
  const fieldMapping = mappings[LEGACY_FO_FIELD];
  if (!isRecord(fieldMapping) || Object.keys(fieldMapping).length === 0) {
    return null;
  }
  const mapping = isRecord(fieldMapping.mapping) ? fieldMapping.mapping : {};
  const leaf = isRecord(mapping[LEGACY_FO_LEAF]) ? mapping[LEGACY_FO_LEAF] : {};
  return typeof leaf.type === 'string' ? leaf.type : null;
}

export interface MigrateIndexesOptions extends ConnectionOptions {
  /** Aggregate index names (backfilled as the `name*` pattern). */
  aggregateIndexes?: string[] | null;
  /** Failure index names (accepted for API compatibility; unused). */
  failureIndexes?: string[] | null;
  /** SMTP TLS index names (backfilled as the `name*` pattern). */
  smtpTlsIndexes?: string[] | null;
  /**
   * Exact index names to check for the pre-5.0.0 `published_policy.fo`
   * `long` mapping, as the caller's prefix/suffix configuration names them.
   */
  legacyFoIndexes?: string[] | null;
}

async function migrateLegacyFoIndex(
  client: Client,
  legacyIndexName: string,
  version: number,
): Promise<void> {
  if (!(await indexExists(client, legacyIndexName))) {
    return;
  }
  if ((await legacyFoFieldType(client, legacyIndexName)) !== 'long') {
    return;
  }
  const newIndexName = `${legacyIndexName}-v${version}`;
  // Nested object form rather than a dotted key: dot expansion depends on
  // the object field's `subobjects` setting, and this shape never does.
  const properties: Record<string, estypes.MappingProperty> = {
    [LEGACY_FO_OBJECT]: {
      properties: {
        [LEGACY_FO_LEAF]: {
          type: 'text',
          fields: { keyword: { type: 'keyword', ignore_above: 256 } },
        },
      },
    } as estypes.MappingProperty,
  };
  logger.info(
    `Migrating ${legacyIndexName} to ${newIndexName}: ` +
      `${LEGACY_FO_FIELD} is mapped as long, as parsedmarc ` +
      'releases before 5.0.0 declared it',
  );
  // The original is deleted only after the reindex succeeds, so a leftover
  // target index is debris of an interrupted attempt; keeping it would fail
  // every later attempt with "resource already exists".
  if (await indexExists(client, newIndexName)) {
    logger.warning(
      `Discarding ${newIndexName} left behind by an earlier ` +
        `interrupted migration of ${legacyIndexName}`,
    );
    await client.indices.delete({ index: newIndexName });
  }
  await client.indices.create({ index: newIndexName });
  await client.indices.putMapping({ index: newIndexName, properties });
  await reindex(
    client,
    legacyIndexName,
    newIndexName,
    clientSettings.get(client)?.bulkHeaders,
  );
  await verifyCopy(client, legacyIndexName, newIndexName);
  await client.indices.delete({ index: legacyIndexName });
}

/** Documents in `index`, failing if some shard did not answer. */
async function countDocuments(client: Client, index: string): Promise<number> {
  const response = await client.count({ index });
  if ((response._shards?.failed ?? 0) > 0) {
    throw new ElasticsearchError(`Could not count the documents of ${index}`);
  }
  return response.count;
}

/** The original is about to be deleted: the copy must be complete. */
async function verifyCopy(
  client: Client,
  sourceIndex: string,
  targetIndex: string,
): Promise<void> {
  await client.indices.refresh({ index: targetIndex });
  const sourceCount = await countDocuments(client, sourceIndex);
  const targetCount = await countDocuments(client, targetIndex);
  if (targetCount !== sourceCount) {
    throw new ElasticsearchError(
      `${targetIndex} holds ${targetCount} documents, ` +
        `${sourceIndex} holds ${sourceCount}`,
    );
  }
}

interface BackfillTarget {
  readonly names: readonly string[];
  readonly query: Query;
  readonly script: string;
  readonly fields: string;
}

async function submitBackfills(
  client: Client,
  target: BackfillTarget,
): Promise<void> {
  for (const name of target.names) {
    const pattern = `${name}*`;
    try {
      const countResponse = await client.count({
        index: pattern,
        query: target.query,
        ignore_unavailable: true,
        allow_no_indices: true,
      });
      const { count } = countResponse;
      if (!count) {
        continue;
      }
      const updateResponse = await client.updateByQuery({
        index: pattern,
        query: target.query,
        script: { source: target.script, lang: 'painless' },
        conflicts: 'proceed',
        wait_for_completion: false,
        ignore_unavailable: true,
        allow_no_indices: true,
      });
      const taskId = updateResponse.task ?? null;
      logger.info(
        `Backfilling ${target.fields} on ` +
          `${count} existing documents in ${pattern} (task ${pyStr(taskId)})`,
      );
    } catch (error) {
      logger.warning(
        `Failed to check/submit the ${target.fields} backfill for ` +
          `${pattern}: ${errorMessage(error)}. This ` +
          'will be retried at the next startup; the manual ' +
          '_update_by_query command in the documentation remains ' +
          'available in the meantime.',
      );
    }
  }
}

/**
 * Runs index migrations and backfills.
 *
 * First, the legacy `published_policy.fo` migration for each name in
 * `legacyFoIndexes`: an index that maps the field as `long` (parsedmarc
 * before 5.0.0) is rebuilt as a `-v2` index with the text/keyword shape, its
 * documents are reindexed into it, and the original is deleted.
 *
 * Second, it backfills `dkim_results_combined`/`spf_results_combined` on
 * aggregate documents and `policies_combined`/`failure_details_combined` on
 * SMTP TLS documents saved before those fields existed, as non-blocking
 * `update_by_query` tasks against each `name*` pattern, guarded by a cheap
 * `count`. Errors are logged as warnings, never thrown: the work is retried
 * at the next startup.
 */
export async function migrateIndexes(
  options: MigrateIndexesOptions = {},
): Promise<void> {
  const { aggregateIndexes, smtpTlsIndexes, legacyFoIndexes } = options;
  const hasAggregate = Boolean(aggregateIndexes?.length);
  const hasSmtpTls = Boolean(smtpTlsIndexes?.length);
  if (!hasAggregate && !hasSmtpTls && !legacyFoIndexes?.length) {
    return;
  }

  const version = 2;
  for (const legacyIndexName of legacyFoIndexes ?? []) {
    try {
      await migrateLegacyFoIndex(
        getConnection(options.client),
        legacyIndexName,
        version,
      );
    } catch (error) {
      logger.warning(
        'Failed the legacy published_policy.fo migration for ' +
          `${legacyIndexName}: ${errorMessage(error)}. This will be retried at the ` +
          'next startup.',
      );
    }
  }

  if (!hasAggregate && !hasSmtpTls) {
    return;
  }

  let client: Client;
  try {
    client = getConnection(options.client);
  } catch (error) {
    logger.warning(
      'Skipping the dkim_results_combined/spf_results_combined/' +
        'policies_combined/failure_details_combined backfill: could ' +
        `not get an Elasticsearch connection: ${errorMessage(error)}. This will be ` +
        'retried at the next startup.',
    );
    return;
  }
  await submitBackfills(client, {
    names: aggregateIndexes ?? [],
    query: COMBINED_BACKFILL_QUERY,
    script: COMBINED_BACKFILL_SCRIPT,
    fields: 'dkim_results_combined/spf_results_combined',
  });
  await submitBackfills(client, {
    names: smtpTlsIndexes ?? [],
    query: SMTP_TLS_COMBINED_BACKFILL_QUERY,
    script: SMTP_TLS_COMBINED_BACKFILL_SCRIPT,
    fields: 'policies_combined/failure_details_combined',
  });
}

export interface SaveOptions extends ConnectionOptions {
  /** The suffix of the name of the index to save to. */
  indexSuffix?: string | null;
  /** The prefix of the name of the index to save to. */
  indexPrefix?: string | null;
  /**
   * Use monthly indexes instead of daily indexes (ignored when
   * `useDataStreams` is set).
   */
  monthlyIndexes?: boolean | null;
  /** The number of shards to use in the index (default 1). */
  numberOfShards?: number;
  /** The number of replicas to use in the index (default 0). */
  numberOfReplicas?: number;
  /**
   * Most indexes one aggregate report may spread over (default 31, 0 = no
   * limit). The sender picks the dates, and each new index takes a shard from
   * the cluster's limit; the records past this go to the report's first
   * index, with their dates intact.
   */
  maxIndexesPerReport?: number;
  /**
   * Save to a data stream named like the index, without the date suffix,
   * instead of to a dated index (see {@link createDataStreams}).
   */
  useDataStreams?: boolean;
}

/** `Search(index=...).query(...).execute()`: the number of hits. */
async function countExisting(
  options: ConnectionOptions,
  index: string,
  query: Query,
): Promise<number> {
  return (await searchExisting(options, index, query)).length;
}

/** The `_source` of the hits of `Search(index=...).query(...).execute()`. */
async function searchExisting(
  options: ConnectionOptions,
  index: string,
  query: Query,
): Promise<unknown[]> {
  const response = await getConnection(options.client).search({
    index,
    query,
    // The undated name in the list is missing until a data stream holds it.
    ignore_unavailable: true,
  });
  return response.hits.hits.map(hit => hit._source);
}

/** The `_source` of up to `size` documents a duplicate search matches. */
async function storedSources(
  options: ConnectionOptions,
  index: string,
  query: Query,
  size: number,
): Promise<unknown[]> {
  const response = await getConnection(options.client).search({
    index,
    query,
    size,
    _source: [...AGGREGATE_RECORD_FIELDS],
    ignore_unavailable: true,
  });
  return response.hits.hits.map(hit => hit._source);
}

/** `Document.save()`: clean, serialize and index the document. */
async function saveDocument(
  options: ConnectionOptions,
  schema: DocumentSchema,
  index: string,
  doc: Record<string, unknown>,
): Promise<void> {
  // The client serializes with JSON.stringify(), which throws on bigints;
  // Python sends counts beyond 2^53 as exact JSON integers.
  const document = rawJsonIntegers(serializeDocument(schema, doc)) as Record<
    string,
    unknown
  >;
  // Data streams accept only op_type=create. No _id is set, so for a dated
  // index it means the same as the default.
  await getConnection(options.client).index({
    index,
    document,
    op_type: 'create',
  });
}

/** The index name without its date: also the name of the data stream. */
function undatedIndexName(base: string, options: SaveOptions): string {
  let index = base;
  if (options.indexSuffix) {
    index = `${index}_${options.indexSuffix}`;
  }
  if (options.indexPrefix) {
    index = `${options.indexPrefix}${index}`;
  }
  return index;
}

/**
 * The indexes a duplicate search covers: the dated indexes of this prefix
 * and suffix, and the data stream (or a pre-5.0.0 undated index) of the
 * same name, so duplicates are caught across a switch between the two. The
 * `-` before the date stops the wildcard at the suffix, so `prod` does not
 * reach `production` and no suffix does not reach every suffix.
 */
function searchPattern(base: string, options: SaveOptions): string {
  const name = undatedIndexName(base, options);
  return `${name}-*,${name}`;
}

function indexSettings(options: SaveOptions): Record<string, unknown> {
  return {
    number_of_shards: options.numberOfShards ?? 1,
    number_of_replicas: options.numberOfReplicas ?? 0,
  };
}

function indexDate(date: PyDateTime, monthly: boolean | null | undefined) {
  return date.strftime(monthly ? '%Y-%m' : '%Y-%m-%d');
}

function isAligned(result: string | null | undefined): boolean {
  return (
    result !== null && result !== undefined && result.toLowerCase() === 'pass'
  );
}

/**
 * The dated indexes of one report, at most `maxIndexesPerReport` of them
 * (parsedmarc: `MAX_INDEXES_PER_REPORT`, 31). Each new index costs a shard;
 * the records past the limit go to the report's first index, keeping their
 * own dates.
 */
class ReportIndexes {
  readonly #limit: number;
  // Distinct dated indexes this report has used, in first-use order.
  readonly #names = new Set<string>();
  #routed = 0;

  constructor(options: SaveOptions) {
    this.#limit = options.maxIndexesPerReport ?? DEFAULT_MAX_INDEXES_PER_REPORT;
  }

  /**
   * The index of a record dated for `name`: `name`, or the report's first
   * index once the limit is reached (`routed`, so it isn't created again).
   */
  pick(name: string): { index: string; routed: boolean } {
    const [first] = this.#names;
    if (
      first === undefined ||
      this.#limit === 0 ||
      this.#names.has(name) ||
      this.#names.size < this.#limit
    ) {
      this.#names.add(name);
      return { index: name, routed: false };
    }
    return { index: first, routed: true };
  }

  /** Count a record saved to the first index instead of its own. */
  countRouted(): void {
    this.#routed += 1;
  }

  /** The warning parsedmarc logs once the report is saved. */
  warnRouted(reportId: unknown): void {
    const [first] = this.#names;
    if (this.#routed === 0 || first === undefined) {
      return;
    }
    logger.warning(
      `${this.#routed} records of report ${sanitizeForLog(pyStr(reportId))} ` +
        `were saved to ${first} instead of their own dated index: a report ` +
        `may create at most ${this.#limit} indexes`,
    );
  }
}

// parsedmarc's records carry `normalized_timespan`; the core type may not
// declare it yet.
type RecordWithTimespan = AggregateRecord & { normalizedTimespan?: boolean };

/**
 * Saves a parsed DMARC aggregate report to Elasticsearch, one document per
 * record.
 *
 * @throws {AlreadySaved} when the report is already in Elasticsearch.
 * @throws {ElasticsearchError} when Elasticsearch fails or rejects the document.
 */
export async function saveAggregateReportToElasticsearch(
  aggregateReport: AggregateReport,
  options: SaveOptions = {},
): Promise<void> {
  logger.info('Saving aggregate report to Elasticsearch');
  const metadata = aggregateReport.reportMetadata;
  const policy = aggregateReport.policyPublished;
  const { orgName, reportId } = metadata;
  const domain = textValue(policy.domain);
  const beginDate = humanTimestampToDatetime(metadata.beginDate, {
    toUtc: true,
  });
  const endDate = humanTimestampToDatetime(metadata.endDate, { toUtc: true });

  const searchIndex = searchPattern('dmarc_aggregate', options);
  const query = andQueries([
    { match_phrase: { org_name: orgName } },
    { match_phrase: { report_id: reportId } },
    { match_phrase: { 'published_policy.domain': domain } },
    { range: { date_begin: { gte: beginDate.isoformat() } } },
    { range: { date_end: { lte: endDate.isoformat() } } },
  ]);
  const beginDateHuman = beginDate.strftime('%Y-%m-%d %H:%M:%SZ');
  const endDateHuman = endDate.strftime('%Y-%m-%d %H:%M:%SZ');

  let existing: unknown[];
  try {
    existing = await searchExisting(options, searchIndex, query);
  } catch (error) {
    throw new ElasticsearchError(
      `Elasticsearch's search for existing report error: ${errorMessage(error)}`,
    );
  }
  const alreadySaved = (): AlreadySaved =>
    new AlreadySaved(
      `An aggregate report ID ${reportId} from ${orgName} about ${pyStr(domain)} ` +
        `with a date range of ${beginDateHuman} UTC to ${endDateHuman} UTC already ` +
        'exists in Elasticsearch',
    );
  const records = aggregateReport.records as RecordWithTimespan[];
  const recordDocument = (
    record: RecordWithTimespan,
    policyDocument: Record<string, unknown> | null,
  ): { aggDoc: Record<string, unknown>; recordBegin: PyDateTime } => {
    const recordBegin = humanTimestampToDatetime(record.intervalBegin, {
      toUtc: true,
      assumeUtc: true,
    });
    const recordEnd = humanTimestampToDatetime(record.intervalEnd, {
      toUtc: true,
      assumeUtc: true,
    });
    const { source, policyEvaluated, identifiers } = record;
    const aggDoc: Record<string, unknown> = {
      xml_schema: aggregateReport.xmlSchema,
      xml_namespace: aggregateReport.xmlNamespace ?? null,
      org_name: metadata.orgName,
      org_email: metadata.orgEmail,
      org_extra_contact_info: metadata.orgExtraContactInfo,
      report_id: metadata.reportId,
      date_range: [recordBegin, recordEnd],
      date_begin: recordBegin,
      date_end: recordEnd,
      normalized_timespan: record.normalizedTimespan ?? null,
      errors: metadata.errors,
      published_policy: policyDocument,
      source_ip_address: source.ipAddress,
      source_country: source.country,
      source_reverse_dns: source.reverseDns,
      source_base_domain: source.baseDomain,
      source_type: source.type,
      source_name: source.name,
      source_asn: source.asn,
      source_as_name: source.asName,
      source_as_domain: source.asDomain,
      message_count: record.count,
      disposition: policyEvaluated.disposition,
      dkim_aligned: isAligned(policyEvaluated.dkim),
      spf_aligned: isAligned(policyEvaluated.spf),
      header_from: identifiers.headerFrom,
      envelope_from: identifiers.envelopeFrom,
      envelope_to: identifiers.envelopeTo,
      np: policy.np ?? null,
      testing: policy.testing ?? null,
      discovery_method: policy.discoveryMethod ?? null,
      generator: metadata.generator ?? null,
      [TIMESTAMP_FIELD]: recordBegin.isoformat(),
    };

    for (const override of policyEvaluated.policyOverrideReasons) {
      appendTo(aggDoc, 'policy_overrides', {
        type: override.type,
        comment: override.comment,
      });
    }
    for (const dkim of record.authResults.dkim) {
      appendTo(aggDoc, 'dkim_results', {
        domain: dkim.domain,
        selector: dkim.selector,
        result: dkim.result,
        human_result: dkim.humanResult ?? null,
      });
      appendTo(
        aggDoc,
        'dkim_results_combined',
        `${dkim.selector} / ${dkim.domain} / ${dkim.result}`,
      );
    }
    for (const spf of record.authResults.spf) {
      appendTo(aggDoc, 'spf_results', {
        domain: spf.domain,
        scope: spf.scope,
        result: spf.result,
        human_result: spf.humanResult ?? null,
      });
      appendTo(
        aggDoc,
        'spf_results_combined',
        `${spf.scope} / ${spf.domain} / ${spf.result}`,
      );
    }
    return { aggDoc, recordBegin };
  };

  // Deviation: parsedmarc takes any document found as the whole report, so
  // a retry after a write failed halfway lost the remaining records. When
  // what was found is part of this report, only the rest is written.
  let storedRecords: ReadonlySet<number> = new Set();
  if (existing.length > 0) {
    // Only a report with more records than documents found can be partial.
    let documents: Record<string, unknown>[] | null = null;
    if (existing.length < records.length) {
      try {
        documents = records.map(record =>
          serializeDocument(
            AGGREGATE_REPORT_DOC,
            recordDocument(record, null).aggDoc,
          ),
        );
      } catch {
        // Its write would fail as well: counted as saved, as before.
        documents = null;
      }
    }
    let stored: ReadonlySet<number> | null;
    try {
      stored = await findStoredRecords(documents, existing, async size =>
        storedSources(options, searchIndex, query, size),
      );
    } catch (error) {
      throw new ElasticsearchError(
        `Elasticsearch's search for existing report error: ${errorMessage(error)}`,
      );
    }
    if (stored === null) {
      throw alreadySaved();
    }
    storedRecords = stored;
    logger.warning(
      `Resuming aggregate report ID ${sanitizeForLog(pyStr(reportId))} from ` +
        `${sanitizeForLog(pyStr(orgName))}: ${stored.size} of ${records.length} ` +
        'records are already in Elasticsearch',
    );
  }
  const publishedPolicy = {
    domain: policy.domain,
    adkim: policy.adkim,
    aspf: policy.aspf,
    p: policy.p,
    sp: policy.sp,
    pct: integerOrNull(policy.pct, 'pct'),
    fo: policy.fo,
    np: policy.np ?? null,
    testing: policy.testing ?? null,
    discovery_method: policy.discoveryMethod ?? null,
  };

  const indexes = new ReportIndexes(options);
  for (const [position, record] of records.entries()) {
    const { aggDoc, recordBegin } = recordDocument(record, publishedPolicy);
    let index = undatedIndexName('dmarc_aggregate', options);
    let routed = false;
    if (!options.useDataStreams) {
      // Picked for stored records too, so the others keep their index.
      ({ index, routed } = indexes.pick(
        `${index}-${indexDate(recordBegin, options.monthlyIndexes)}`,
      ));
    }
    if (storedRecords.has(position)) {
      continue;
    }
    if (routed) {
      indexes.countRouted();
    } else if (options.useDataStreams) {
      await createDataStreams(
        [index],
        indexSettings(options),
        INDEX_MAPPINGS.aggregate,
        options,
      );
    } else {
      await createIndexes(
        [index],
        indexSettings(options),
        INDEX_MAPPINGS.aggregate,
        options,
      );
    }

    try {
      // _AggregateReportDoc.save() derives passed_dmarc from the alignment.
      aggDoc.passed_dmarc = aggDoc.spf_aligned || aggDoc.dkim_aligned;
      await saveDocument(options, AGGREGATE_REPORT_DOC, index, aggDoc);
    } catch (error) {
      throw new ElasticsearchError(
        `Elasticsearch error: ${errorMessage(error)}`,
      );
    }
  }
  indexes.warnRouted(reportId);
}

const ADDRESS_HEADERS = ['from', 'to', 'reply-to'] as const;

/**
 * Flatten a mailparser address header (`[[display_name, address], ...]`) to
 * one string from its first address: the bare address when the display
 * name is empty, otherwise `Name <address>`. `null` when there is no address
 * (`From:`, `To: undisclosed-recipients:;`).
 */
function flattenAddressHeader(value: unknown): unknown {
  if (pyLength(value) === 0) {
    return null;
  }
  const first = pyIndex(value, 0);
  if (pyIndex(first, 0) === '') {
    return pyIndex(first, 1);
  }
  return `${pyJoin(' <', first)}>`;
}

function pyLength(value: unknown): number | null {
  return Array.isArray(value) || typeof value === 'string'
    ? value.length
    : null;
}

/** `value[index]` for the lists and strings header values can be. */
function pyIndex(value: unknown, index: number): unknown {
  if (Array.isArray(value) || typeof value === 'string') {
    if (index >= value.length) {
      throw new Error('list index out of range');
    }
    return value[index];
  }
  throw new TypeError(`'${typeof value}' object is not subscriptable`);
}

/** `separator.join(value)` for a list of strings or a string. */
function pyJoin(separator: string, value: unknown): string {
  if (typeof value === 'string') {
    return [...value].join(separator);
  }
  if (Array.isArray(value)) {
    return value.map(String).join(separator);
  }
  throw new TypeError('can only join an iterable');
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * Saves a parsed DMARC failure report to Elasticsearch.
 *
 * @throws {AlreadySaved} when the failure sample is already in Elasticsearch.
 * @throws {ElasticsearchError} when Elasticsearch fails or rejects the document.
 * @throws {InvalidFailureReport} when the report lacks a required field.
 */
export async function saveFailureReportToElasticsearch(
  failureReport: FailureReport,
  options: SaveOptions = {},
): Promise<void> {
  logger.info('Saving failure report to Elasticsearch');
  const parsedSample = getKey(failureReport, 'parsedSample');
  const sampleDateValue = getKey(parsedSample, 'date');
  let sampleDate: PyDateTime | null = null;
  if (sampleDateValue !== null && sampleDateValue !== undefined) {
    try {
      sampleDate = humanTimestampToDatetime(String(sampleDateValue));
    } catch (error) {
      if (!isDateError(error)) {
        throw error;
      }
      throw new InvalidFailureReport(
        `Invalid sample Date: ${sanitizeForLog(errorMessage(error))}`,
        { cause: error },
      );
    }
  }
  const originalHeaders = asRecord(getKey(parsedSample, 'headers'));
  const headers: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(originalHeaders)) {
    // The cluster reads a dot in a field name as a nested object, so that
    // `Subject.x` would make `sample.headers.subject` an object in the index.
    const field = name.toLowerCase().replaceAll('.', '_');
    // And it rejects the whole document for a field without a name.
    if (field !== '') {
      setOwn(headers, field, value);
    }
  }

  // arrival_date_utc is a UTC wall-clock string; without assumeUtc the
  // epoch below would be read as local time and skewed by the host's offset.
  const arrivalDateUtc = String(getKey(failureReport, 'arrivalDateUtc'));
  const arrivalDate = humanTimestampToDatetime(arrivalDateUtc, {
    assumeUtc: true,
  });
  const arrivalDateEpochMilliseconds = Math.trunc(
    arrivalDate.timestamp() * MS_PER_SECOND,
  );

  const searchIndex = [
    searchPattern('dmarc_failure', options),
    searchPattern('dmarc_forensic', options),
  ].join(',');
  const queries: Query[] = [
    { match: { arrival_date: arrivalDateEpochMilliseconds } },
  ];

  let from: Record<string, unknown> | null = null;
  let to: Record<string, unknown> | null = null;
  let subject: unknown = null;
  // From, To and Reply-To are flattened to their first address so they can
  // be displayed and aggregated as strings. A header with no address is left
  // out of the document; From and To also feed the dedup query.
  for (const name of ADDRESS_HEADERS) {
    if (Object.hasOwn(headers, name)) {
      const flattened = flattenAddressHeader(headers[name]);
      if (flattened === null) {
        Reflect.deleteProperty(headers, name);
      } else {
        headers[name] = flattened;
      }
    }
  }
  if (Object.hasOwn(headers, 'from')) {
    from = { 'sample.headers.from': headers.from };
    queries.push({ match_phrase: from });
  }
  if (Object.hasOwn(headers, 'to')) {
    to = { 'sample.headers.to': headers.to };
    queries.push({ match_phrase: to });
  }
  if (Object.hasOwn(headers, 'subject')) {
    subject = headers.subject;
    queries.push({ match_phrase: { 'sample.headers.subject': subject } });
  }

  let existing: number;
  try {
    existing = await countExisting(options, searchIndex, andQueries(queries));
  } catch (error) {
    throw new ElasticsearchError(
      `Elasticsearch's search for existing report error: ${errorMessage(error)}`,
    );
  }
  if (existing > 0) {
    throw new AlreadySaved(
      `A failure sample to ${pyStr(to)} from ${pyStr(from)} ` +
        `with a subject of ${pyStr(subject)} and arrival date of ${arrivalDateUtc} ` +
        'already exists in ' +
        'Elasticsearch',
    );
  }

  const sample: Record<string, unknown> = {
    raw: getKey(failureReport, 'sample'),
    headers,
    headers_only: getKey(failureReport, 'sampleHeadersOnly'),
    date: sampleDate,
    subject: getKey(parsedSample, 'subject'),
    filename_safe_subject: getKey(parsedSample, 'filenameSafeSubject'),
    body: getKey(parsedSample, 'body'),
  };
  const addressLists = [
    ['to', 'to'],
    ['replyTo', 'reply_to'],
    ['cc', 'cc'],
    ['bcc', 'bcc'],
  ] as const;
  for (const [key, field] of addressLists) {
    for (const address of getKey(parsedSample, key) as unknown[]) {
      appendTo(sample, field, {
        display_name: getKey(address, 'displayName'),
        address: getKey(address, 'address'),
      });
    }
  }
  for (const attachment of getKey(parsedSample, 'attachments') as unknown[]) {
    appendTo(sample, 'attachments', {
      filename: getKey(attachment, 'filename'),
      content_type: getKey(attachment, 'mailContentType'),
      sha256: getKey(attachment, 'sha256'),
    });
  }

  try {
    const source = getKey(failureReport, 'source');
    const failureDoc: Record<string, unknown> = {
      feedback_type: getKey(failureReport, 'feedbackType'),
      user_agent: getKey(failureReport, 'userAgent'),
      version: getKey(failureReport, 'version'),
      original_mail_from: getKey(failureReport, 'originalMailFrom'),
      arrival_date: arrivalDateEpochMilliseconds,
      domain: getKey(failureReport, 'reportedDomain'),
      original_envelope_id: getKey(failureReport, 'originalEnvelopeId'),
      authentication_results: getKey(failureReport, 'authenticationResults'),
      delivery_results: getKey(failureReport, 'deliveryResult'),
      source_ip_address: getKey(source, 'ipAddress'),
      source_country: getKey(source, 'country'),
      source_reverse_dns: getKey(source, 'reverseDns'),
      source_base_domain: getKey(source, 'baseDomain'),
      source_asn: getKey(source, 'asn'),
      source_as_name: getKey(source, 'asName'),
      source_as_domain: getKey(source, 'asDomain'),
      authentication_mechanisms: getKey(
        failureReport,
        'authenticationMechanisms',
      ),
      auth_failure: getKey(failureReport, 'authFailure'),
      dkim_domain: getKey(failureReport, 'dkimDomain'),
      original_rcpt_to: getKey(failureReport, 'originalRcptTo'),
      sample,
      [TIMESTAMP_FIELD]: arrivalDate.isoformat(),
    };

    let index = undatedIndexName('dmarc_failure', options);
    if (options.useDataStreams) {
      await createDataStreams(
        [index],
        indexSettings(options),
        INDEX_MAPPINGS.failure,
        options,
      );
    } else {
      index = `${index}-${indexDate(arrivalDate, options.monthlyIndexes)}`;
      await createIndexes(
        [index],
        indexSettings(options),
        INDEX_MAPPINGS.failure,
        options,
      );
    }
    try {
      await saveDocument(options, FAILURE_REPORT_DOC, index, failureDoc);
    } catch (error) {
      throw new ElasticsearchError(
        `Elasticsearch error: ${errorMessage(error)}`,
      );
    }
  } catch (error) {
    if (error instanceof KeyError) {
      throw new InvalidFailureReport(
        `Failure report missing required field: ${error.message}`,
      );
    }
    throw error;
  }
}

/**
 * Saves a parsed SMTP TLS report to Elasticsearch.
 *
 * @throws {AlreadySaved} when the report is already in Elasticsearch.
 * @throws {ElasticsearchError} when Elasticsearch fails or rejects the document.
 */
export async function saveSmtpTlsReportToElasticsearch(
  report: SMTPTLSReport,
  options: SaveOptions = {},
): Promise<void> {
  logger.info('Saving smtp tls report to Elasticsearch');
  const orgName = report.organizationName;
  const { reportId } = report;
  const beginDate = humanTimestampToDatetime(report.beginDate, { toUtc: true });
  const endDate = humanTimestampToDatetime(report.endDate, { toUtc: true });
  const beginDateHuman = beginDate.strftime('%Y-%m-%d %H:%M:%SZ');
  const endDateHuman = endDate.strftime('%Y-%m-%d %H:%M:%SZ');

  const query = andQueries([
    { match_phrase: { org_name: orgName } },
    { match_phrase: { report_id: reportId } },
    { match: { date_begin: beginDate.isoformat() } },
    { match: { date_end: endDate.isoformat() } },
  ]);
  const searchIndex = searchPattern('smtp_tls', options);

  let existing: number;
  try {
    existing = await countExisting(options, searchIndex, query);
  } catch (error) {
    throw new ElasticsearchError(
      `Elasticsearch's search for existing report error: ${errorMessage(error)}`,
    );
  }
  if (existing > 0) {
    throw new AlreadySaved(
      `An SMTP TLS report ID ${reportId} from ` +
        ` ${orgName} with a date range of ` +
        `${beginDateHuman} UTC to ` +
        `${endDateHuman} UTC already ` +
        'exists in Elasticsearch',
    );
  }

  let index = undatedIndexName('smtp_tls', options);
  if (!options.useDataStreams) {
    index = `${index}-${indexDate(beginDate, options.monthlyIndexes)}`;
  }
  // `org_name` (not the declared `organization_name`) is what parsedmarc
  // stores, and what the dashboards query.
  const smtpTlsDoc: Record<string, unknown> = {
    org_name: report.organizationName,
    date_range: [beginDate, endDate],
    date_begin: beginDate,
    date_end: endDate,
    contact_info: report.contactInfo,
    report_id: report.reportId,
    [TIMESTAMP_FIELD]: beginDate.isoformat(),
  };

  for (const policy of report.policies) {
    const policyStrings =
      'policyStrings' in policy ? policy.policyStrings : null;
    const mxHostPatterns =
      'mxHostPatterns' in policy ? policy.mxHostPatterns : null;
    // One composed string per policy and per failure detail: dashboards
    // cannot terms-aggregate the subfields of an object array without a
    // cross-product (parsedmarc issue #169).
    const policyDomainCombined = policy.policyDomain || 'none';
    const policyTypeCombined = policy.policyType || 'none';
    appendTo(
      smtpTlsDoc,
      'policies_combined',
      `${policyDomainCombined} / ${policyTypeCombined}`,
    );
    // `policy_string` (singular) is the key parsedmarc writes.
    const policyDoc: Record<string, unknown> = {
      policy_domain: policy.policyDomain,
      policy_type: policy.policyType,
      successful_session_count: policy.successfulSessionCount,
      failed_session_count: policy.failedSessionCount,
      policy_string: policyStrings ?? null,
      mx_host_patterns: mxHostPatterns ?? null,
    };
    if ('failureDetails' in policy) {
      for (const detail of policy.failureDetails ?? []) {
        // The parser's key is additional_info_uri; the long form is
        // accepted too for reports built by other callers.
        const longForm = detail as { additionalInformationUri?: string };
        let additionalInformationUri: unknown = null;
        if ('additionalInfoUri' in detail) {
          additionalInformationUri = detail.additionalInfoUri;
        } else if ('additionalInformationUri' in detail) {
          additionalInformationUri = longForm.additionalInformationUri;
        }
        const pick = (key: keyof typeof detail): unknown =>
          key in detail ? detail[key] : null;
        const sendingMtaIp = pick('sendingMtaIp');
        const receivingIp = pick('receivingIp');
        const receivingMxHostname = pick('receivingMxHostname');
        appendTo(policyDoc, 'failure_details', {
          result_type: detail.resultType,
          ip_address: pick('ipAddress'),
          sending_mta_ip: ipOrNull(sendingMtaIp, 'sending_mta_ip'),
          receiving_mx_hostname: receivingMxHostname,
          receiving_mx_helo: pick('receivingMxHelo'),
          receiving_ip: ipOrNull(receivingIp, 'receiving_ip'),
          failed_session_count: detail.failedSessionCount,
          additional_information_uri: additionalInformationUri,
          failure_reason_code: pick('failureReasonCode'),
        });
        appendTo(
          smtpTlsDoc,
          'failure_details_combined',
          [
            policyDomainCombined,
            policyTypeCombined,
            detail.resultType || 'none',
            pyStr(sendingMtaIp || 'none'),
            pyStr(receivingIp || 'none'),
            pyStr(receivingMxHostname || 'none'),
          ].join(' / '),
        );
      }
    }
    appendTo(smtpTlsDoc, 'policies', policyDoc);
  }

  if (options.useDataStreams) {
    await createDataStreams(
      [index],
      indexSettings(options),
      INDEX_MAPPINGS.smtpTls,
      options,
    );
  } else {
    await createIndexes(
      [index],
      indexSettings(options),
      INDEX_MAPPINGS.smtpTls,
      options,
    );
  }

  try {
    await saveDocument(options, SMTP_TLS_REPORT_DOC, index, smtpTlsDoc);
  } catch (error) {
    throw new ElasticsearchError(`Elasticsearch error: ${errorMessage(error)}`);
  }
}

/** Backward-compatible alias of {@link saveFailureReportToElasticsearch}. */
export const saveForensicReportToElasticsearch: typeof saveFailureReportToElasticsearch =
  saveFailureReportToElasticsearch;
