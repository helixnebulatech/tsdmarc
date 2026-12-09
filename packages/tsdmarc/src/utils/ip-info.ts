// IP address enrichment, ported from parsedmarc/utils.py: the IP database
// (`load_ip_db`, `_get_ip_database_path`, `get_ip_address_db_record`,
// `get_ip_address_country`), the IPinfo Lite API (`configure_ipinfo_api`,
// `_ipinfo_api_lookup`, `_normalize_ip_record`), the reverse DNS map
// (`load_reverse_dns_map`, `get_service_from_reverse_dns_base_domain`) and
// `get_ip_address_info`.

import { randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  existsSync,
  rmSync,
  statSync,
  type Stats,
} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Reader, type Response as MmdbResponse } from 'maxmind';

import type { IPAddressCache, ParserConfig } from '../config';
import {
  DEFAULT_DNS_MAX_RETRIES,
  DEFAULT_DNS_TIMEOUT,
  MAX_FAILED_REVERSE_DNS_SECONDS_PER_REPORT,
  MAX_REVERSE_DNS_SECONDS_PER_REPORT,
  SLOW_REVERSE_DNS_SECONDS,
  USER_AGENT,
} from '../constants';
import { InvalidIPinfoAPIKey, IPDatabaseError } from '../errors';
import { getLogger, logger } from '../log';
import type { IPAddressInfo, ReverseDNSMap, ReverseDNSService } from '../types';
import { readCsvDicts, type CsvDictRow } from './csv-reader';
import { getReverseDns } from './dns';
import { getBaseDomain, loadPslOverrides } from './domains';
import {
  describeHttpError,
  HTTPError,
  httpGet,
  InvalidURL,
  redactUrl,
} from './http';
import { numericHost } from './numeric-host';
import { pyStrip } from './py-str';
import { getBundledIpDbPath, getResourcePath } from './resources';

const DEFAULT_IP_DB_URL =
  'https://github.com/domainaware/parsedmarc/raw/refs/heads/master/parsedmarc/resources/ipinfo/ipinfo_lite.mmdb';
const DEFAULT_REVERSE_DNS_MAP_URL =
  'https://raw.githubusercontent.com/domainaware/parsedmarc/master/parsedmarc/resources/maps/base_reverse_dns_map.csv';

const DOWNLOAD_TIMEOUT_SECONDS = 60;
const MAX_IP_DB_BYTES = 512 * 1024 * 1024;
const MAX_REVERSE_DNS_MAP_BYTES = 64 * 1024 * 1024;
const MAX_IPINFO_RESPONSE_BYTES = 1024 * 1024;
const CACHE_DIRECTORY_NAME = 'tsdmarc';
const IP_DB_FILE_NAME = 'ipinfo_lite.mmdb';
const UNIVERSAL_NEWLINE = /\r\n?/gu;
const IP_DB_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Module-level state the loaders write (parsedmarc's `_IP_DB_PATH`,
 * `_LAST_LOGGED_IP_DB_PATH` and `_IPINFO_API_TOKEN` globals). Exposed so a
 * CLI can snapshot and restore it around a configuration reload.
 */
export interface IpInfoState {
  /** The database selected by `loadIpDb()` (downloaded, cached or bundled). */
  ipDbPath: string | null;
  /** The last database path logged, so the selection is logged when it changes. */
  lastLoggedIpDbPath: string | null;
  /** IPinfo Lite API token; `null` disables the API. */
  ipinfoApiToken: string | null;
}

export const ipInfoState: IpInfoState = {
  ipDbPath: null,
  lastLoggedIpDbPath: null,
  ipinfoApiToken: null,
};

/** The IPinfo Lite REST API. Authentication uses the documented `?token=` query parameter. */
export const IPINFO_API_URL = 'https://api.ipinfo.io/lite';
/** IPinfo API request timeout, in seconds. */
export const IPINFO_API_TIMEOUT = 5.0;

/** Country and ASN fields of an IP address. */
export interface IPDatabaseRecord {
  country: string | null;
  asn: number | null;
  asName: string | null;
  asDomain: string | null;
}

export interface LoadIpDbOptions {
  /** Always use a local/bundled database file. */
  alwaysUseLocalFile?: boolean;
  /** Path to a local MMDB file. */
  localFilePath?: string | null;
  /** URL to the MMDB database file. */
  url?: string | null;
  /** Do not make online requests. */
  offline?: boolean;
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * The directory `ipDbCacheDir()` chose, keyed by the candidate it checked
 * (parsedmarc's `_IP_DB_CACHE_DIR`), so a rejected candidate is warned about
 * once per process and the temporary directory that replaces it is reused.
 * Exported for tests.
 */
export const ipDbCacheState: {
  chosen: { candidate: string; directory: string } | null;
} = { chosen: null };

/** `os.homedir()`, or `~` (a relative path) when there is none. */
function homeDirectory(): string {
  try {
    return os.homedir() || '~';
  } catch {
    // Python's expanduser() returns "~" unchanged without HOME or a
    // passwd entry; the relative result is refused below.
    return '~';
  }
}

/**
 * The per-user directory the IP database download is cached in
 * (parsedmarc's `_ip_db_cache_dir_candidate`):
 * `%LOCALAPPDATA%\tsdmarc\cache` on Windows, otherwise
 * `$XDG_CACHE_HOME/tsdmarc` when `XDG_CACHE_HOME` is absolute (the XDG Base
 * Directory specification says a relative one is invalid), else
 * `~/.cache/tsdmarc`.
 */
export function ipDbCacheDirCandidate(
  platform: NodeJS.Platform = process.platform,
): string {
  const join = platform === 'win32' ? path.win32.join : path.join;
  if (platform === 'win32') {
    const base =
      process.env.LOCALAPPDATA || join(homeDirectory(), 'AppData', 'Local');
    return join(base, CACHE_DIRECTORY_NAME, 'cache');
  }
  const xdgCacheHome = process.env.XDG_CACHE_HOME;
  if (xdgCacheHome && path.isAbsolute(xdgCacheHome)) {
    return path.join(xdgCacheHome, CACHE_DIRECTORY_NAME);
  }
  return path.join(homeDirectory(), '.cache', CACHE_DIRECTORY_NAME);
}

const PRIVATE_DIRECTORY_MODE = 0o700;
const GROUP_OTHER_WRITE_BITS = 0o022;

// Python's OSError subclass and strerror for the errors creating or
// reading a directory raises.
const OS_ERRORS: Readonly<Record<string, readonly [string, string]>> = {
  EACCES: ['PermissionError', 'Permission denied'],
  EEXIST: ['FileExistsError', 'File exists'],
  ELOOP: ['OSError', 'Too many levels of symbolic links'],
  ENAMETOOLONG: ['OSError', 'File name too long'],
  ENOENT: ['FileNotFoundError', 'No such file or directory'],
  ENOSPC: ['OSError', 'No space left on device'],
  ENOTDIR: ['NotADirectoryError', 'Not a directory'],
  EPERM: ['PermissionError', 'Operation not permitted'],
  EROFS: ['OSError', 'Read-only file system'],
};

/** `ClassName: strerror`, as parsedmarc prints an `OSError`. */
function describeOsError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const known = code === undefined ? undefined : OS_ERRORS[code];
  if (known !== undefined) {
    return `${known[0]}: ${known[1]}`;
  }
  return `OSError: ${error instanceof Error ? error.message : String(error)}`;
}

/** The effective uid, or `undefined` where there is none (Windows). */
function effectiveUid(): number | undefined {
  return process.geteuid?.();
}

/**
 * Creates `directory` (mode 0700) if it does not exist and `create` is
 * true, and returns why it is unsafe to cache the IP database in, or `null`
 * if it is safe (parsedmarc's `_ip_db_cache_dir_problem`): it must be an
 * absolute path, a directory and not a symlink, writable, and on POSIX
 * owned by the current user and not writable by its group or by others. An
 * existing directory's mode is never changed, since it may belong to
 * someone else.
 */
export async function ipDbCacheDirProblem(
  directory: string,
  options: { create?: boolean } = {},
): Promise<string | null> {
  const create = options.create ?? true;
  if (!path.isAbsolute(directory)) {
    return 'it is not an absolute path';
  }
  let info: Stats;
  try {
    if (create) {
      // The mode applies only to the directories this call creates.
      await fs.mkdir(directory, {
        recursive: true,
        mode: PRIVATE_DIRECTORY_MODE,
      });
    }
    info = await fs.lstat(directory);
  } catch (error) {
    return create
      ? `it cannot be created (${describeOsError(error)})`
      : `it cannot be read (${describeOsError(error)})`;
  }
  if (!info.isDirectory()) {
    return 'it is not a directory (a symlink, or another kind of file)';
  }
  const uid = effectiveUid();
  if (uid !== undefined) {
    if (info.uid !== uid) {
      return 'it is owned by another user';
    }
    if ((info.mode & GROUP_OTHER_WRITE_BITS) !== 0) {
      return 'it is writable by its group or by others';
    }
  }
  try {
    await fs.access(directory, fsConstants.W_OK);
  } catch {
    return 'it is not writable';
  }
  return null;
}

/**
 * The directory to cache the downloaded IP database in (parsedmarc's
 * `_ip_db_cache_dir`): the per-user directory when
 * {@link ipDbCacheDirProblem} finds nothing wrong with it, otherwise a new
 * private temporary directory (mode 0700, unpredictable name) removed when
 * the process exits, so the database is downloaded again on every run. The
 * choice is remembered for the process. Throws when the temporary directory
 * can't be created.
 */
async function ipDbCacheDir(): Promise<string> {
  const candidate = ipDbCacheDirCandidate();
  const remembered = ipDbCacheState.chosen;
  if (remembered !== null && remembered.candidate === candidate) {
    return remembered.directory;
  }
  let directory = candidate;
  const problem = await ipDbCacheDirProblem(candidate);
  if (problem !== null) {
    directory = await fs.mkdtemp(
      path.join(os.tmpdir(), `${CACHE_DIRECTORY_NAME}-`),
    );
    const temporary = directory;
    process.once('exit', () => {
      try {
        rmSync(temporary, { recursive: true, force: true });
      } catch {
        // Like shutil.rmtree(ignore_errors=True).
      }
    });
    logger.warning(
      `Not using ${candidate} for the IP database cache: ${problem}; ` +
        'using a temporary directory for this run, so the IP database ' +
        'will be downloaded again on every run',
    );
  }
  ipDbCacheState.chosen = { candidate, directory };
  return directory;
}

/**
 * The directory to look for a cached IP database in when no download will
 * happen, or `null` if there is none (parsedmarc's
 * `_existing_ip_db_cache_dir`): the one {@link ipDbCacheDir} already chose
 * for the current candidate, else the candidate if it exists and passes the
 * checks. Nothing is created and nothing is warned about.
 */
async function existingIpDbCacheDir(): Promise<string | null> {
  const candidate = ipDbCacheDirCandidate();
  const remembered = ipDbCacheState.chosen;
  if (remembered !== null && remembered.candidate === candidate) {
    return remembered.directory;
  }
  const problem = await ipDbCacheDirProblem(candidate, { create: false });
  if (problem !== null) {
    logger.debug(
      `Not looking for a cached IP database in ${candidate}: ${problem}`,
    );
    return null;
  }
  return candidate;
}

/**
 * Why the cached IP database whose `lstat()` is `info` must not be used, or
 * `null` if it may (parsedmarc's `_cached_ip_db_problem`): it must be a
 * regular file (not a symlink) and, on POSIX, owned by the current user.
 */
function cachedIpDbProblem(info: Stats): string | null {
  if (info.isSymbolicLink()) {
    return 'it is a symlink';
  }
  if (!info.isFile()) {
    return 'it is not a regular file';
  }
  const uid = effectiveUid();
  if (uid !== undefined && info.uid !== uid) {
    return 'it is owned by another user';
  }
  return null;
}

/**
 * The cached download in `directory`, if it passes
 * {@link cachedIpDbProblem}; otherwise `null`, with a warning unless
 * `quiet`.
 */
async function usableCachedIpDb(
  directory: string,
  quiet = false,
): Promise<string | null> {
  const cachedPath = path.join(directory, IP_DB_FILE_NAME);
  let info: Stats;
  try {
    info = await fs.lstat(cachedPath);
  } catch {
    return null; // No cached copy
  }
  const problem = cachedIpDbProblem(info);
  if (problem === null) {
    return cachedPath;
  }
  if (!quiet) {
    logger.warning(
      `Ignoring the cached IP database at ${cachedPath}: ${problem}`,
    );
  }
  return null;
}

/** Whether `body` opens as a MMDB database. */
function isValidIpDb(body: Uint8Array): boolean {
  try {
    const buffer = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    new Reader<MmdbResponse>(buffer);
    return true;
  } catch {
    // maxmind throws for a file that is not a MMDB; anything it throws
    // means the same here, so the body never becomes the cached copy.
    return false;
  }
}

/**
 * Writes `data` to a new, uniquely named file created exclusively in the
 * directory of `filePath` (mode 0600; never an existing file or a symlink),
 * then renames it over `filePath`: an atomic rename replaces a symlink at
 * `filePath` as a directory entry instead of following it.
 */
async function writeFileAtomically(
  filePath: string,
  data: Uint8Array,
): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, data, { flag: 'wx', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true });
    throw error;
  }
}

/** Uses the bundled copy, or warns that there is none. */
async function useBundledIpDb(): Promise<void> {
  const bundledPath = await getBundledIpDbPath();
  if (bundledPath === null) {
    logger.warning(
      'No bundled IP database found; install @tsdmarc/ipinfo-lite or set ip_db_path',
    );
    return;
  }
  ipInfoState.ipDbPath = bundledPath;
  logger.info('Using bundled IP database');
}

/**
 * Downloads the IP-to-country MMDB database from a URL and caches it
 * locally. An existing `localFilePath` is used as-is, with no download. On
 * download failure (or when offline), a previously cached download is used
 * if available, falling back to the bundled copy from `@tsdmarc/ipinfo-lite`.
 *
 * The download is cached as `ipinfo_lite.mmdb` in a per-user directory
 * (`$XDG_CACHE_HOME/tsdmarc` or `~/.cache/tsdmarc`;
 * `%LOCALAPPDATA%\tsdmarc\cache` on Windows), which must be a real
 * directory, not a symlink, writable, and on POSIX owned by the current
 * user and not group- or world-writable; otherwise a private temporary
 * directory is used for this process only. With `offline` or
 * `alwaysUseLocalFile` nothing is downloaded, so no directory is created: a
 * cached copy is looked for only in the directory an earlier download in
 * this process used, else in the per-user directory if it already exists
 * and passes the same checks. A download that isn't a MMDB database is
 * discarded, and the cached copy is used only if it is a regular file (not
 * a symlink) owned by the current user.
 */
export async function loadIpDb(options: LoadIpDbOptions = {}): Promise<void> {
  const url = options.url ?? DEFAULT_IP_DB_URL;
  const localFilePath = options.localFilePath ?? null;

  if (localFilePath !== null && isFile(localFilePath)) {
    ipInfoState.ipDbPath = localFilePath;
    logger.info(`Using local IP database at ${localFilePath}`);
    return;
  }

  const download = !(options.offline || options.alwaysUseLocalFile);
  let cacheDir: string | null;
  if (download) {
    try {
      cacheDir = await ipDbCacheDir();
    } catch (error) {
      // Only the temporary-directory fallback can throw.
      logger.warning(
        `Failed to create a temporary IP database cache: ${(error as Error).message}`,
      );
      cacheDir = null;
    }
  } else {
    // No download, so nothing to cache: look for an earlier download
    // without creating a directory or warning about one.
    cacheDir = await existingIpDbCacheDir();
  }
  if (cacheDir === null) {
    await useBundledIpDb();
    return;
  }
  const cachedPath = path.join(cacheDir, IP_DB_FILE_NAME);

  if (download) {
    try {
      logger.debug(`Trying to fetch IP database from ${redactUrl(url)}...`);
      const response = await httpGet(url, {
        headers: { 'User-Agent': USER_AGENT },
        timeout: DOWNLOAD_TIMEOUT_SECONDS,
        maxBytes: MAX_IP_DB_BYTES,
      });
      response.raiseForStatus();
      if (isValidIpDb(response.body)) {
        await writeFileAtomically(cachedPath, response.body);
        ipInfoState.ipDbPath = cachedPath;
        logger.info('IP database updated successfully');
        return;
      }
      logger.warning('Downloaded IP database is not a valid MMDB file');
    } catch (error) {
      if (error instanceof HTTPError || error instanceof InvalidURL) {
        logger.warning(
          `Failed to fetch IP database: ${describeHttpError(error)}`,
        );
      } else {
        logger.warning(
          `Failed to save IP database: ${(error as Error).message}`,
        );
      }
    }
  }

  // Fall back to a previously cached copy if available
  const cached = await usableCachedIpDb(cacheDir);
  if (cached !== null) {
    ipInfoState.ipDbPath = cached;
    logger.info('Using cached IP database');
    return;
  }

  // Final fallback: bundled copy
  await useBundledIpDb();
}

/**
 * Configure the IPinfo Lite REST API as the primary source for IP lookups.
 *
 * With a token, `getIpAddressDbRecord()` queries the API first and falls
 * back to the MMDB on network errors or non-2xx responses. An invalid token
 * raises `InvalidIPinfoAPIKey`.
 *
 * With `probe` (the default), the token is verified by looking up
 * `1.1.1.1`: a 401/403 raises `InvalidIPinfoAPIKey`; other errors are
 * logged and the token is still accepted so per-request fallback can take
 * over.
 */
export async function configureIpinfoApi(
  token: string | null,
  options: { probe?: boolean } = {},
): Promise<void> {
  ipInfoState.ipinfoApiToken = token || null;

  if (!ipInfoState.ipinfoApiToken || options.probe === false) {
    return;
  }

  // ipinfoApiLookup() raises InvalidIPinfoAPIKey on 401/403 (which must
  // propagate) and returns null on any other failure.
  if ((await ipinfoApiLookup('1.1.1.1')) === null) {
    logger.warning('IPinfo API probe failed (will fall back per-request)');
  } else {
    logger.info('IPinfo API configured');
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Look up an IP via the IPinfo Lite REST API. Returns `null` when no token
 * is configured, on network error, on a malformed response body, or on any
 * non-2xx response other than 401/403, which raise `InvalidIPinfoAPIKey`.
 */
export async function ipinfoApiLookup(
  ipAddress: string,
): Promise<IPDatabaseRecord | null> {
  const token = ipInfoState.ipinfoApiToken;
  if (!token) {
    return null;
  }

  const url = `${IPINFO_API_URL}/${encodeURIComponent(ipAddress)}`;
  let response: Awaited<ReturnType<typeof httpGet>>;
  try {
    response = await httpGet(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      params: { token },
      timeout: IPINFO_API_TIMEOUT,
      maxBytes: MAX_IPINFO_RESPONSE_BYTES,
    });
  } catch (error) {
    if (!(error instanceof HTTPError)) {
      throw error;
    }
    logger.debug(
      `IPinfo API request for ${ipAddress} failed: ${error.message}`,
    );
    return null;
  }

  if (response.status === 401 || response.status === 403) {
    throw new InvalidIPinfoAPIKey(
      `IPinfo API rejected the configured token (HTTP ${response.status})`,
    );
  }
  if (!response.isSuccess) {
    logger.debug(
      `IPinfo API returned HTTP ${response.status} for ${ipAddress}`,
    );
    return null;
  }

  let payload: unknown;
  try {
    payload = response.json();
  } catch {
    logger.debug(`IPinfo API returned non-JSON for ${ipAddress}`);
    return null;
  }
  if (!isPlainObject(payload)) {
    return null;
  }

  return normalizeIpRecord(payload);
}

// Python's str.isdigit() also accepts non-ASCII digits; real ASNs are ASCII.
const ASN_DIGITS_RE = /^[0-9]+$/u;

function isPyInt(value: unknown): value is number {
  // Python's isinstance(x, int): JSON/MMDB integers (bool is not expected here).
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * Normalize an IPinfo / MaxMind / DBIP record to the internal shape: country
 * as ISO code, ASN as a plain number, AS name, AS domain lowercased.
 */
export function normalizeIpRecord(
  record: Record<string, unknown>,
): IPDatabaseRecord {
  let country: string | null = null;
  let asn: number | null = null;
  let asName: string | null = null;
  let asDomain: string | null = null;

  let code = record.country_code;
  if (code === undefined || code === null) {
    const nested = record.country;
    if (isPlainObject(nested)) {
      code = nested.iso_code;
    }
  }
  if (typeof code === 'string') {
    country = code;
  }

  const rawAsn = record.asn;
  if (isPyInt(rawAsn)) {
    asn = rawAsn;
  } else if (typeof rawAsn === 'string' && rawAsn) {
    let digits = rawAsn;
    if (digits.startsWith('AS')) {
      digits = digits.slice(2);
    }
    if (digits.startsWith('as')) {
      digits = digits.slice(2);
    }
    if (ASN_DIGITS_RE.test(digits)) {
      asn = Number(digits);
    }
  }
  if (asn === null) {
    const mmAsn = record.autonomous_system_number;
    if (isPyInt(mmAsn)) {
      asn = mmAsn;
    }
  }

  const name = record.as_name || record.autonomous_system_organization;
  if (typeof name === 'string' && name) {
    asName = name;
  }
  const domain = record.as_domain;
  if (typeof domain === 'string' && domain) {
    asDomain = domain.toLowerCase();
  }

  return { country, asn, asName, asDomain };
}

// Last-resort fallbacks for unusual installs where the bundled database is
// missing. Country-only databases (GeoLite2 / DBIP) lack the ASN fields
// source attribution depends on, so an incidental system GeoIP file must
// never shadow the managed database
// (https://github.com/domainaware/parsedmarc/issues/810). To use MaxMind or
// DBIP data deliberately, set the ip_db_path option.
const SYSTEM_DB_PATHS: readonly string[] = [
  'ipinfo_lite.mmdb',
  'GeoLite2-Country.mmdb',
  '/usr/local/share/GeoIP/GeoLite2-Country.mmdb',
  '/usr/share/GeoIP/GeoLite2-Country.mmdb',
  '/var/lib/GeoIP/GeoLite2-Country.mmdb',
  '/var/local/lib/GeoIP/GeoLite2-Country.mmdb',
  '/usr/local/var/GeoIP/GeoLite2-Country.mmdb',
  '%SystemDrive%\\ProgramData\\MaxMind\\GeoIPUpdate\\GeoIP\\GeoLite2-Country.mmdb',
  'C:\\GeoIP\\GeoLite2-Country.mmdb',
  'dbip-country-lite.mmdb',
  'dbip-country.mmdb',
];

const MISSING_BUNDLED_DB = path.join(
  'node_modules',
  '@tsdmarc',
  'ipinfo-lite',
  'data',
  IP_DB_FILE_NAME,
);

/** Select the database file for a lookup (parsedmarc's `_get_ip_database_path`). */
export async function getIpDatabasePath(
  dbPath: string | null,
): Promise<string> {
  let selected = dbPath;
  if (selected !== null && !isFile(selected)) {
    logger.warning(
      `No file exists at ${selected}. Falling back to an ` +
        'included copy of the IPinfo IP to Country ' +
        'Lite database.',
    );
    selected = null;
  }

  // The managed database takes precedence: the one selected by loadIpDb()
  // (downloaded, cached, or bundled), or the bundled copy directly for
  // library callers that never call loadIpDb().
  if (selected === null && ipInfoState.ipDbPath !== null) {
    selected = ipInfoState.ipDbPath;
  }

  if (selected === null) {
    const bundledPath =
      (await getBundledIpDbPath()) ?? path.resolve(MISSING_BUNDLED_DB);
    if (isFile(bundledPath)) {
      selected = bundledPath;
    } else {
      // Nothing found anywhere: keep the bundled path so the stat() below
      // throws an ENOENT error naming the expected install location.
      selected =
        SYSTEM_DB_PATHS.find(systemPath => existsSync(systemPath)) ??
        bundledPath;
    }
  }

  if (selected !== ipInfoState.lastLoggedIpDbPath) {
    // Log per selected path, not per lookup: this runs on every uncached
    // IP lookup and would flood debug output.
    logger.debug(`Using IP database at ${selected}`);
    ipInfoState.lastLoggedIpDbPath = selected;
  }

  const { mtimeMs } = await fs.stat(selected);
  if (Date.now() - mtimeMs > IP_DB_MAX_AGE_MS) {
    logger.warning('IP database is more than a month old');
  }

  return selected;
}

interface OpenReader {
  path: string;
  mtimeMs: number;
  size: number;
  reader: Reader<MmdbResponse>;
}

// parsedmarc opens the database on every lookup; reading a 25 MB file per
// IP is too slow here, so the open reader is reused while the file is
// unchanged.
let openReader: OpenReader | null = null;

// The last file that failed to open: without this, every lookup would read
// it again and warn again.
let unreadableDb: Omit<OpenReader, 'reader'> | null = null;

/** The reader of a database file, or `null` when it can't be opened. */
async function getReader(dbPath: string): Promise<Reader<MmdbResponse> | null> {
  const { mtimeMs, size } = await fs.stat(dbPath);
  if (
    openReader !== null &&
    openReader.path === dbPath &&
    openReader.mtimeMs === mtimeMs &&
    openReader.size === size
  ) {
    return openReader.reader;
  }
  if (
    unreadableDb !== null &&
    unreadableDb.path === dbPath &&
    unreadableDb.mtimeMs === mtimeMs &&
    unreadableDb.size === size
  ) {
    return null;
  }
  try {
    const reader = new Reader<MmdbResponse>(await fs.readFile(dbPath));
    openReader = { path: dbPath, mtimeMs, size, reader };
    return reader;
  } catch (error) {
    unreadableDb = { path: dbPath, mtimeMs, size };
    logger.warning(
      `Could not open IP database ${dbPath}: ${(error as Error).message}`,
    );
    return null;
  }
}

/**
 * The reader for a lookup: the selected database, else the cached download,
 * else the bundled copy. parsedmarc raises from the lookup, which its
 * per-record handler turns into a report without those records.
 */
async function openIpDatabase(
  dbPath: string | null,
): Promise<Reader<MmdbResponse>> {
  let selected: string;
  try {
    selected = await getIpDatabasePath(dbPath);
  } catch (error) {
    throw new IPDatabaseError((error as Error).message, {
      cause: error,
      code: (error as NodeJS.ErrnoException).code,
    });
  }
  const reader = await getReader(selected);
  if (reader !== null) {
    return reader;
  }
  const cacheDir = await existingIpDbCacheDir();
  const fallbacks = [
    cacheDir === null ? null : await usableCachedIpDb(cacheDir, true),
    await getBundledIpDbPath(),
  ];
  for (const fallback of fallbacks) {
    if (fallback !== null && fallback !== selected && isFile(fallback)) {
      // oxlint-disable-next-line no-await-in-loop -- tried in order
      const fallbackReader = await getReader(fallback);
      if (fallbackReader !== null) {
        return fallbackReader;
      }
    }
  }
  throw new IPDatabaseError(
    `No usable IP database: could not open ${selected}`,
  );
}

/**
 * Look up an IP and return country and ASN fields.
 *
 * If the IPinfo Lite API is configured (`configureIpinfoApi()`), it is
 * queried first; any non-fatal failure falls through to the MMDB. An
 * invalid API token raises `InvalidIPinfoAPIKey`. MaxMind/DBIP
 * country-only databases carry only the country, so the ASN fields come
 * back `null` for them.
 */
export async function getIpAddressDbRecord(
  ipAddress: string,
  options: { dbPath?: string | null; skipApi?: boolean } = {},
): Promise<IPDatabaseRecord> {
  // parsedmarc only finds out in the MMDB lookup, after asking the API: a
  // sender's source_ip of `me` returns the data of this host's own network.
  const address = numericHost(ipAddress);
  const apiRecord = options.skipApi ? null : await ipinfoApiLookup(ipAddress);
  if (apiRecord !== null) {
    return apiRecord;
  }

  const reader = await openIpDatabase(options.dbPath ?? null);
  const record: unknown = reader.get(address);
  if (!isPlainObject(record)) {
    return { country: null, asn: null, asName: null, asDomain: null };
  }
  return normalizeIpRecord(record);
}

/**
 * The ISO code of the country of an IPv4 or IPv6 address, or `null` when
 * unknown. `dbPath` is a MMDB file from IPinfo, MaxMind or DBIP.
 */
export async function getIpAddressCountry(
  ipAddress: string,
  options: { dbPath?: string | null } = {},
): Promise<string | null> {
  return (await getIpAddressDbRecord(ipAddress, options)).country;
}

export interface LoadReverseDnsMapOptions {
  /** Always use a local map file. */
  alwaysUseLocalFile?: boolean;
  /** Path to a local map file. */
  localFilePath?: string | null;
  /** URL to a reverse DNS map. */
  url?: string | null;
  /** Do not make online requests. */
  offline?: boolean;
  /** Path to a local PSL overrides file. */
  pslOverridesPath?: string | null;
  /** URL to a PSL overrides file. */
  pslOverridesUrl?: string | null;
}

function requiredField(row: CsvDictRow, key: string): string {
  if (!row.has(key)) {
    throw new Error(`KeyError: '${key}'`);
  }
  const value = row.get(key);
  if (typeof value !== 'string') {
    throw new TypeError(`'NoneType' object has no attribute 'strip'`);
  }
  return value;
}

function loadCsv(reverseDnsMap: ReverseDNSMap, text: string): void {
  for (const row of readCsvDicts(text)) {
    const key = pyStrip(requiredField(row, 'base_reverse_dns').toLowerCase());
    reverseDnsMap.set(key, {
      name: pyStrip(requiredField(row, 'name')),
      type: pyStrip(requiredField(row, 'type')),
    });
  }
}

/**
 * Loads the reverse DNS map from a URL or local file.
 *
 * Repopulates the given map in place. The URL is tried first; on
 * failure (or when `offline` / `alwaysUseLocalFile` is set) the local path
 * is used, defaulting to the bundled CSV. The PSL overrides are reloaded
 * first with the same flags, so map entries that depend on a folded base
 * domain resolve against the current overrides.
 *
 * parsedmarc clears the map before downloading; here the new entries are
 * built aside and swapped in at once, so concurrent lookups never see a
 * half-loaded map (and never cache results computed from it). Concurrent
 * loads of the same map share one download.
 */
export function loadReverseDnsMap(
  reverseDnsMap: ReverseDNSMap,
  options: LoadReverseDnsMapOptions = {},
): Promise<void> {
  const running = reverseDnsMapLoads.get(reverseDnsMap);
  if (running !== undefined) {
    return running;
  }
  const load = fetchReverseDnsMap(reverseDnsMap, options).finally(() => {
    reverseDnsMapLoads.delete(reverseDnsMap);
  });
  reverseDnsMapLoads.set(reverseDnsMap, load);
  return load;
}

const reverseDnsMapLoads = new WeakMap<ReverseDNSMap, Promise<void>>();

async function fetchReverseDnsMap(
  reverseDnsMap: ReverseDNSMap,
  options: LoadReverseDnsMapOptions,
): Promise<void> {
  const alwaysUseLocalFile = options.alwaysUseLocalFile ?? false;
  const offline = options.offline ?? false;
  await loadPslOverrides({
    alwaysUseLocalFile,
    localFilePath: options.pslOverridesPath ?? null,
    url: options.pslOverridesUrl ?? null,
    offline,
  });

  const url = options.url ?? DEFAULT_REVERSE_DNS_MAP_URL;

  const loaded: ReverseDNSMap = new Map();
  try {
    if (!(offline || alwaysUseLocalFile)) {
      let body = '';
      try {
        logger.debug(
          `Trying to fetch reverse DNS map from ${redactUrl(url)}...`,
        );
        const response = await httpGet(url, {
          headers: { 'User-Agent': USER_AGENT },
          timeout: DOWNLOAD_TIMEOUT_SECONDS,
          maxBytes: MAX_REVERSE_DNS_MAP_BYTES,
        });
        response.raiseForStatus();
        body = response.text();
        loadCsv(loaded, body);
      } catch (error) {
        if (error instanceof HTTPError || error instanceof InvalidURL) {
          logger.warning(
            `Failed to fetch reverse DNS map: ${describeHttpError(error)}`,
          );
        } else {
          logger.warning('Not a valid CSV file');
          // parsedmarc logs this line through the root logger.
          getLogger('root').debug('Response body:');
          logger.debug(body);
        }
      }
    }

    if (loaded.size === 0) {
      logger.info('Loading included reverse DNS map...');
      const filePath =
        options.localFilePath ?? getResourcePath('base_reverse_dns_map.csv');
      // Python's text-mode open() translates \r\n and \r to \n (universal
      // newlines); the downloaded text goes to csv untranslated.
      const text = await fs.readFile(filePath, 'utf8');
      loadCsv(loaded, text.replaceAll(UNIVERSAL_NEWLINE, '\n'));
    }
  } finally {
    // Swap synchronously, keeping what was loaded even when a bad local
    // file throws part-way (Python fills the map in place).
    reverseDnsMap.clear();
    for (const [key, value] of loaded) {
      reverseDnsMap.set(key, value);
    }
  }
}

export interface GetServiceOptions extends LoadReverseDnsMapOptions {
  /** A reverse DNS map; loaded into when empty. */
  reverseDnsMap?: ReverseDNSMap | null;
}

/**
 * The service of a base domain from reverse DNS. Unknown services have the
 * base domain as name and a `null` type.
 */
export async function getServiceFromReverseDnsBaseDomain(
  baseDomain: string,
  options: GetServiceOptions = {},
): Promise<ReverseDNSService> {
  const key = pyStrip(baseDomain.toLowerCase());
  const reverseDnsMap =
    options.reverseDnsMap ?? new Map<string, ReverseDNSService>();

  if (reverseDnsMap.size === 0) {
    await loadReverseDnsMap(reverseDnsMap, {
      alwaysUseLocalFile: options.alwaysUseLocalFile ?? false,
      localFilePath: options.localFilePath ?? null,
      url: options.url ?? null,
      offline: options.offline ?? false,
      pslOverridesPath: options.pslOverridesPath ?? null,
      pslOverridesUrl: options.pslOverridesUrl ?? null,
    });
  }

  return reverseDnsMap.get(key) ?? { name: key, type: null };
}

export interface GetIpAddressInfoOptions {
  /**
   * Take every option below from this config (its IP address cache,
   * reverse DNS map, DNS settings, ...), the way parsedmarc's parsers call
   * `get_ip_address_info()`. Options given alongside it are ignored.
   */
  config?: ParserConfig | null;
  /** Path to a MMDB file from IPinfo, MaxMind, or DBIP. */
  ipDbPath?: string | null;
  /** Path to a reverse DNS map file. */
  reverseDnsMapPath?: string | null;
  /** Do not download files. */
  alwaysUseLocalFiles?: boolean;
  /** URL to the reverse DNS map file. */
  reverseDnsMapUrl?: string | null;
  /** Cache storage. */
  cache?: IPAddressCache | null;
  /** A reverse DNS map. */
  reverseDnsMap?: ReverseDNSMap | null;
  /** Do not make online queries for geolocation or DNS. */
  offline?: boolean;
  /** Nameservers to use (Cloudflare's public DNS resolvers by default). */
  nameservers?: readonly string[] | null;
  /** DNS timeout, in seconds. */
  timeout?: number;
  /** Times to retry on timeout or other transient DNS errors. */
  retries?: number;
  /** Path to a local PSL overrides file. */
  pslOverridesPath?: string | null;
  /** URL to a PSL overrides file. */
  pslOverridesUrl?: string | null;
}

/** The `getIpAddressInfo()` options parsedmarc's parsers pass from a config. */
function optionsFromConfig(config: ParserConfig): GetIpAddressInfoOptions {
  return {
    cache: config.ipAddressCache,
    ipDbPath: config.ipDbPath,
    alwaysUseLocalFiles: config.alwaysUseLocalFiles,
    reverseDnsMapPath: config.reverseDnsMapPath,
    reverseDnsMapUrl: config.reverseDnsMapUrl,
    reverseDnsMap: config.reverseDnsMap,
    offline: config.offline,
    nameservers: config.nameservers,
    timeout: config.dnsTimeout,
    retries: config.dnsRetries,
    pslOverridesPath: config.pslOverridesPath,
    pslOverridesUrl: config.pslOverridesUrl,
  };
}

/**
 * Reverse DNS, country, ASN, and service information for an IP address.
 */
export async function getIpAddressInfo(
  ip: string,
  input: GetIpAddressInfoOptions = {},
): Promise<IPAddressInfo> {
  const options = input.config ? optionsFromConfig(input.config) : input;
  const ipAddress = ip.toLowerCase();
  // Before the logs and lookups below: `ip` comes from the report's sender.
  numericHost(ipAddress);
  const cache = options.cache ?? null;
  const offline = options.offline ?? false;
  const alwaysUseLocalFiles = options.alwaysUseLocalFiles ?? false;
  if (cache !== null) {
    const cachedInfo = cache.get(ipAddress);
    if (cachedInfo && isPlainObject(cachedInfo) && 'ipAddress' in cachedInfo) {
      logger.debug(`IP address ${ipAddress} was found in cache`);
      return cachedInfo;
    }
  }
  const info: IPAddressInfo = {
    ipAddress,
    reverseDns: null,
    country: null,
    baseDomain: null,
    name: null,
    type: null,
    asn: null,
    asName: null,
    asDomain: null,
  };
  let reverseDns: string | null = null;
  if (!offline) {
    reverseDns = await getReverseDns(ipAddress, {
      nameservers: options.nameservers ?? null,
      timeout: options.timeout ?? DEFAULT_DNS_TIMEOUT,
      retries: options.retries ?? DEFAULT_DNS_MAX_RETRIES,
    });
  }
  const dbRecord = await getIpAddressDbRecord(ipAddress, {
    dbPath: options.ipDbPath ?? null,
  });
  info.country = dbRecord.country;
  info.asn = dbRecord.asn;
  info.asName = dbRecord.asName;
  info.asDomain = dbRecord.asDomain;
  info.reverseDns = reverseDns;

  const mapOptions: LoadReverseDnsMapOptions = {
    alwaysUseLocalFile: alwaysUseLocalFiles,
    localFilePath: options.reverseDnsMapPath ?? null,
    url: options.reverseDnsMapUrl ?? null,
    offline,
    pslOverridesPath: options.pslOverridesPath ?? null,
    pslOverridesUrl: options.pslOverridesUrl ?? null,
  };

  if (reverseDns === null) {
    logger.debug(`IP address ${ipAddress} reverse_dns not found`);
    // Fall back to ASN data for source attribution. reverseDns and
    // baseDomain stay null so consumers can tell an ASN-derived row apart
    // from one resolved via a real PTR.
    const mapValue =
      options.reverseDnsMap ?? new Map<string, ReverseDNSService>();
    if (mapValue.size === 0) {
      await loadReverseDnsMap(mapValue, mapOptions);
    }
    const service = info.asDomain ? mapValue.get(info.asDomain) : undefined;
    if (service !== undefined) {
      info.name = service.name;
      info.type = service.type;
    } else if (info.asName) {
      // ASN domain not in the map: surface the raw AS name with no
      // classification. Better than leaving the row unattributed.
      info.name = info.asName;
    }
  } else {
    const baseDomain = getBaseDomain(reverseDns);
    if (baseDomain !== null) {
      const service = await getServiceFromReverseDnsBaseDomain(baseDomain, {
        ...mapOptions,
        reverseDnsMap: options.reverseDnsMap ?? null,
      });
      info.baseDomain = baseDomain;
      info.type = service.type;
      info.name = service.name;
    }
  }

  // Don't cache weak-fallback attributions: rows with no PTR whose ASN
  // domain wasn't in the map, so the name is just the raw AS name.
  // getReverseDns() turns every DNS error into null, so a transient PTR
  // failure looks like a real no-PTR case here; caching it would lock in a
  // misattribution for the cache's 4 hours.
  const weakFallback =
    info.reverseDns === null &&
    info.type === null &&
    info.name !== null &&
    info.name === info.asName;
  if (cache !== null && !weakFallback) {
    cache.set(ipAddress, info);
    logger.debug(`IP address ${ipAddress} added to cache`);
  }

  return info;
}

/**
 * The clock the reverse DNS budget reads, in seconds (parsedmarc's
 * `time.monotonic`). Exported so tests can replace it.
 */
export const reverseDnsClock: { monotonic: () => number } = {
  monotonic: (): number => performance.now() / 1000,
};

/** The budget options of a {@link ParserConfig}. */
export type ReverseDnsBudgetLimits = Pick<
  ParserConfig,
  | 'maxFailedLookupTimePerReport'
  | 'maxLookupTimePerReport'
  | 'maxLookupsPerReport'
>;

/**
 * Per-report state that bounds the time an aggregate report spends in
 * reverse DNS lookups (parsedmarc's `_ReverseDNSBudget`,
 * GHSA-rwfh-ww9c-jm9m). A limit of `0` is no limit.
 */
export class ReverseDnsBudget {
  /**
   * Seconds of failed or slow lookups the report may still spend
   * (`maxFailedLookupTimePerReport`, parsedmarc's
   * `MAX_FAILED_REVERSE_DNS_SECONDS_PER_REPORT`).
   */
  secondsLeft: number;
  /**
   * Seconds of lookups of any kind the report may still spend
   * (`maxLookupTimePerReport`, parsedmarc's
   * `MAX_REVERSE_DNS_SECONDS_PER_REPORT`).
   */
  totalSecondsLeft: number;
  /** Online lookups the report may still make (`maxLookupsPerReport`; not in parsedmarc). */
  lookupsLeft: number;
  /**
   * Source information already produced in this report, by lowercase IP
   * address, so each distinct IP is looked up at most once per report.
   */
  readonly memo: Map<string, IPAddressInfo> = new Map();
  /**
   * Whether a budget is spent; the report's remaining IPs are then enriched
   * from the local IP database and reverse DNS map only.
   */
  exhausted = false;
  /** The limits, for the warnings. */
  readonly limits: Readonly<ReverseDnsBudgetLimits>;

  constructor(
    limits: ReverseDnsBudgetLimits = {
      maxFailedLookupTimePerReport: MAX_FAILED_REVERSE_DNS_SECONDS_PER_REPORT,
      maxLookupTimePerReport: MAX_REVERSE_DNS_SECONDS_PER_REPORT,
      maxLookupsPerReport: 0,
    },
  ) {
    this.limits = {
      maxFailedLookupTimePerReport: limits.maxFailedLookupTimePerReport,
      maxLookupTimePerReport: limits.maxLookupTimePerReport,
      maxLookupsPerReport: limits.maxLookupsPerReport,
    };
    this.secondsLeft = limitOrInfinity(limits.maxFailedLookupTimePerReport);
    this.totalSecondsLeft = limitOrInfinity(limits.maxLookupTimePerReport);
    this.lookupsLeft = limitOrInfinity(limits.maxLookupsPerReport);
  }
}

function limitOrInfinity(limit: number): number {
  return limit > 0 ? limit : Number.POSITIVE_INFINITY;
}

const REVERSE_DNS_BUDGET_FALLBACK =
  '; the remaining records are enriched from the local IP database and ' +
  'reverse DNS map only';

/** Python's `f"{seconds:.0f}"`: round half to even. */
function formatSeconds(seconds: number): string {
  const floor = Math.floor(seconds);
  const fraction = seconds - floor;
  let rounded = Math.round(seconds);
  if (fraction === 0.5) {
    rounded = floor % 2 === 0 ? floor : floor + 1;
  }
  return String(rounded);
}

/**
 * The source information of one record's `source_ip` (parsedmarc's
 * `_enrich_record_source`).
 *
 * A record's source IP is chosen by the report's sender, and a reverse zone
 * that never answers costs the whole DNS lifetime, so the time of every
 * online lookup (reverse DNS map and PSL downloads and the IPinfo API
 * included) is charged to `budget` once it returns. A lookup that returns
 * no PTR, or takes at least `SLOW_REVERSE_DNS_SECONDS` even though it found
 * one, is charged to the failed-or-slow budget; every lookup is charged to
 * the total budget. Once either is spent (or the report made
 * `maxLookupsPerReport` online lookups), one warning names the limit
 * reached, and the remaining IPs are looked up `offline` without the IP
 * address cache (neither read nor written, because the IP may well have a
 * PTR); the IPinfo API is still asked. An IP already seen in this report is
 * answered from `budget.memo` and not charged. `offline` lookups are never
 * charged or counted.
 */
export async function enrichRecordSource(
  sourceIp: string,
  config: ParserConfig,
  budget: ReverseDnsBudget,
): Promise<IPAddressInfo> {
  const ip = sourceIp.toLowerCase();
  const known = budget.memo.get(ip);
  if (known !== undefined) {
    return { ...known };
  }
  const common = optionsFromConfig(config);
  let result: IPAddressInfo;
  if (budget.exhausted || config.offline) {
    result = await getIpAddressInfo(ip, {
      ...common,
      offline: true,
      cache: budget.exhausted ? null : common.cache,
    });
  } else {
    const start = reverseDnsClock.monotonic();
    result = await getIpAddressInfo(ip, { ...common, offline: false });
    const elapsed = reverseDnsClock.monotonic() - start;
    budget.totalSecondsLeft -= elapsed;
    budget.lookupsLeft -= 1;
    if (result.reverseDns === null || elapsed >= SLOW_REVERSE_DNS_SECONDS) {
      budget.secondsLeft -= elapsed;
    }
    const { limits } = budget;
    if (budget.secondsLeft <= 0) {
      budget.exhausted = true;
      logger.warning(
        'Reverse DNS lookups for this report failed or were slow for ' +
          `${formatSeconds(limits.maxFailedLookupTimePerReport)} seconds` +
          REVERSE_DNS_BUDGET_FALLBACK,
      );
    } else if (budget.totalSecondsLeft <= 0) {
      budget.exhausted = true;
      logger.warning(
        'Reverse DNS lookups for this report took more than ' +
          `${formatSeconds(limits.maxLookupTimePerReport)} seconds` +
          REVERSE_DNS_BUDGET_FALLBACK,
      );
    } else if (budget.lookupsLeft <= 0) {
      budget.exhausted = true;
      logger.warning(
        `Reverse DNS lookups for this report reached ${limits.maxLookupsPerReport} source IPs` +
          REVERSE_DNS_BUDGET_FALLBACK,
      );
    }
  }
  budget.memo.set(ip, { ...result });
  return result;
}
