/* global AbortSignal */
import { Buffer } from 'node:buffer';
import { execFile as execFileCb, fork } from 'node:child_process';
import console from 'node:console';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

export const DEFAULT_PORT = 4780;
export const DEFAULT_RELEASES_URL = 'https://api.github.com/repos/Franz-89/lead-outreach/releases/latest';
export const USER_AGENT = 'lead-outreach-launcher';
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const SHUTDOWN_TIMEOUT_MS = 120_000;
export const HEALTH_INTERVAL_MS = 2_000;
export const HEALTH_TIMEOUT_MS = 90_000;
export const CRASH_WINDOW_MS = 10 * 60 * 1000;
export const MAX_CRASHES_IN_WINDOW = 3;
export const RESTART_DELAY_MS = 1_000;
export const DB_FILENAME = 'lead-outreach.sqlite';

const MIN_NODE_MAJOR = 22;
const APP_DATA_NAME = 'lead-outreach';
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRIES = 3;
const RENAME_WAIT_MS = 50;

const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Returns the launcher root directory (overridable with LEAD_OUTREACH_HOME). */
export function getRootDir(env = process.env) {
  if (env.LEAD_OUTREACH_HOME) return resolve(env.LEAD_OUTREACH_HOME);
  return dirname(fileURLToPath(import.meta.url));
}

/** Per-user data directory, matching src/server/config/paths.ts. */
export function getDataDir(env = process.env, platform = process.platform) {
  if (env.LEAD_OUTREACH_DATA_DIR) return resolve(env.LEAD_OUTREACH_DATA_DIR);
  if (platform === 'win32') {
    return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), APP_DATA_NAME);
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', APP_DATA_NAME);
  }
  return join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), APP_DATA_NAME);
}

/** Port the local server listens on, matching src/server/port.ts. */
export function getPort(env = process.env) {
  const port = Number(env.PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

/**
 * Resolves the tar executable. On Windows, explicitly prefers System32 bsdtar
 * over any GNU tar (e.g. Git for Windows) that may appear earlier on PATH.
 */
export function resolveTarCommand(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
    const bsdtar = join(systemRoot, 'System32', 'tar.exe');
    if (existsSync(bsdtar)) return bsdtar;
    return 'tar.exe';
  }
  return 'tar';
}

/** Reads autoUpdate from <dataDir>/settings.json; missing file or field defaults to true. */
export function readAutoUpdateSetting(dataDirPath) {
  const file = join(dataDirPath, 'settings.json');
  if (!existsSync(file)) return true;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.autoUpdate === 'boolean') {
      return parsed.autoUpdate;
    }
    return true;
  } catch {
    return true;
  }
}

/** Atomic write via temp sibling + rename with transient Windows lock retries. */
export function writeFileAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  if (Buffer.isBuffer(content)) {
    writeFileSync(tmp, content);
  } else {
    writeFileSync(tmp, content, 'utf8');
  }
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : undefined;
      if (attempt < RENAME_RETRIES && typeof code === 'string' && TRANSIENT_RENAME_CODES.has(code)) {
        sleepSync(RENAME_WAIT_MS * (attempt + 1));
        continue;
      }
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}

/** Strips a leading "v"/"V" and surrounding whitespace from a version tag. */
export function normalizeVersion(tag) {
  return String(tag).trim().replace(/^v/i, '');
}

/** Parses strict MAJOR.MINOR.PATCH semver (optional leading v). Returns null for prereleases or invalid strings. */
export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Numerically compares two semver strings. Returns -1, 0, or 1. */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`Invalid semver: "${a}" vs "${b}"`);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/** True when candidate is strictly newer than current. */
export function isNewerVersion(candidate, current) {
  return compareSemver(candidate, current) > 0;
}

/** Expected release zip asset name for the given version (one package for every supported Node version). */
export function expectedAssetName(version) {
  return `lead-outreach-v${normalizeVersion(version)}-win-x64.zip`;
}

/**
 * Validates a GitHub release object and selects the zip + sha256 assets.
 * Returns null if the release is a draft, prerelease, or has a non-semver tag.
 */
export function selectReleaseAssets(release) {
  if (!release || typeof release !== 'object') return null;
  if (release.draft === true || release.prerelease === true) return null;
  if (typeof release.tag_name !== 'string') return null;
  if (!parseSemver(release.tag_name)) return null;

  const version = normalizeVersion(release.tag_name);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const zipName = expectedAssetName(version);
  const shaName = `${zipName}.sha256`;

  const zipAsset = assets.find((a) => a && a.name === zipName && typeof a.browser_download_url === 'string') ?? null;
  const sha256Asset = assets.find((a) => a && a.name === shaName && typeof a.browser_download_url === 'string') ?? null;

  return { version, zipAsset, sha256Asset };
}

/** Fetches the latest release JSON from GitHub (or LEAD_OUTREACH_RELEASES_URL). */
export async function fetchLatestRelease({
  releasesUrl = process.env.LEAD_OUTREACH_RELEASES_URL || DEFAULT_RELEASES_URL,
  fetchImpl = fetch,
  timeoutMs = 30_000,
} = {}) {
  const res = await fetchImpl(releasesUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
  }
  return await res.json();
}

/** Reads <rootDir>/current.json. */
export function readCurrentState(rootDir) {
  const file = join(rootDir, 'current.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || typeof raw.current !== 'string' || !raw.current.trim()) {
    throw new Error(`Invalid current.json in ${rootDir}`);
  }
  return {
    current: normalizeVersion(raw.current),
    previous: typeof raw.previous === 'string' && raw.previous.trim() ? normalizeVersion(raw.previous) : null,
    rejected: Array.isArray(raw.rejected)
      ? raw.rejected.filter((v) => typeof v === 'string' && v.trim()).map(normalizeVersion)
      : [],
  };
}

/** Atomically writes <rootDir>/current.json. */
export function writeCurrentState(rootDir, state) {
  writeFileAtomic(join(rootDir, 'current.json'), `${JSON.stringify(state, null, 2)}\n`);
}

/** Atomically writes <rootDir>/update-status.json. */
export function writeUpdateStatus(rootDir, status) {
  writeFileAtomic(join(rootDir, 'update-status.json'), `${JSON.stringify(status, null, 2)}\n`);
}

/** Reads <rootDir>/update-status.json, or returns null when missing/invalid. */
export function readUpdateStatus(rootDir) {
  const file = join(rootDir, 'update-status.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Extracts a 64-char lowercase hex SHA-256 from a .sha256 file string. */
export function parseSha256Text(text) {
  if (typeof text !== 'string') return null;
  const match = /^([0-9a-fA-F]{64})(?:\s+.*)?$/.exec(text.trim());
  return match ? match[1].toLowerCase() : null;
}

/** Computes the SHA-256 hex digest of a file on disk. */
export async function computeFileSha256(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex').toLowerCase();
}

/** Verifies a file's SHA-256 against the expected hex string. */
export async function verifyFileSha256(filePath, expectedHex) {
  const normalized = parseSha256Text(expectedHex);
  if (!normalized) return false;
  const actual = await computeFileSha256(filePath);
  return actual === normalized;
}

/** Downloads a URL to destPath via a temporary .part file. */
export async function downloadFile(url, destPath, { fetchImpl = fetch, timeoutMs = 120_000 } = {}) {
  mkdirSync(dirname(destPath), { recursive: true });
  const partPath = `${destPath}.${randomUUID()}.part`;
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
    }
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(partPath, buf);
    } else {
      await pipeline(Readable.fromWeb(res.body), createWriteStream(partPath));
    }
    renameSync(partPath, destPath);
  } catch (err) {
    rmSync(partPath, { force: true });
    throw err;
  }
}

/** Extracts a zip package into <rootDir>/versions/<version> via a temp directory using bsdtar. */
export async function extractZipToVersion(rootDir, zipPath, version, { tarCommand = resolveTarCommand() } = {}) {
  const normalized = normalizeVersion(version);
  const versionsDir = join(rootDir, 'versions');
  mkdirSync(versionsDir, { recursive: true });
  const tmpDir = join(versionsDir, `.tmp-${normalized}-${randomUUID()}`);
  const targetDir = join(versionsDir, normalized);

  mkdirSync(tmpDir, { recursive: true });
  try {
    await execFile(tarCommand, ['-xf', zipPath, '-C', tmpDir], { windowsHide: true });
    const entry = join(tmpDir, 'dist', 'server', 'index.js');
    if (!existsSync(entry)) {
      throw new Error('pacchetto non valido: manca dist/server/index.js');
    }
    rmSync(targetDir, { recursive: true, force: true });
    renameSync(tmpDir, targetDir);
    return targetDir;
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

/** Copies <dataDir>/lead-outreach.sqlite to <dataDir>/backups/pre-<version>-<timestamp>.sqlite if present. */
export function backupDatabase(dataDirPath, version, now = new Date()) {
  const dbPath = join(dataDirPath, DB_FILENAME);
  if (!existsSync(dbPath)) return null;
  const backupsDir = join(dataDirPath, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const backupPath = join(backupsDir, `pre-${normalizeVersion(version)}-${stamp}.sqlite`);
  copyFileSync(dbPath, backupPath);
  return backupPath;
}

/** Copies launcher/launcher.mjs and launcher/start.cmd from versionDir to rootDir if different. */
export function syncLauncherFiles(rootDir, versionDir) {
  const files = ['launcher.mjs', 'start.cmd'];
  const updated = [];
  for (const name of files) {
    const src = join(versionDir, 'launcher', name);
    if (!existsSync(src)) continue;
    const dst = join(rootDir, name);
    const srcBuf = readFileSync(src);
    const dstBuf = existsSync(dst) ? readFileSync(dst) : null;
    if (!dstBuf || Buffer.compare(srcBuf, dstBuf) !== 0) {
      writeFileAtomic(dst, srcBuf);
      updated.push(name);
    }
  }
  return updated;
}

/** Deletes all directories under <rootDir>/versions/ except those in keepVersions. */
export function pruneOldVersions(rootDir, keepVersions) {
  const versionsDir = join(rootDir, 'versions');
  if (!existsSync(versionsDir)) return [];
  const keep = new Set(keepVersions.filter(Boolean).map(normalizeVersion));
  const deleted = [];
  for (const entry of readdirSync(versionsDir)) {
    if (keep.has(entry)) continue;
    rmSync(join(versionsDir, entry), { recursive: true, force: true });
    deleted.push(entry);
  }
  return deleted;
}

/** Pure crash-window helper: filters old crashes, appends now, reports if limit is reached. */
export function recordCrash(timestamps, now, windowMs = CRASH_WINDOW_MS, maxCrashes = MAX_CRASHES_IN_WINDOW) {
  const recent = timestamps.filter((t) => now - t < windowMs);
  recent.push(now);
  return { timestamps: recent, exceeded: recent.length >= maxCrashes };
}

/** Forks versions/<version>/dist/server/index.js with the contract environment. */
export function spawnServer(rootDir, version, { env = process.env, silent = false } = {}) {
  const versionDir = join(rootDir, 'versions', normalizeVersion(version));
  const entry = join(versionDir, 'dist', 'server', 'index.js');
  return fork(entry, [], {
    cwd: versionDir,
    silent,
    env: {
      ...env,
      NODE_ENV: 'production',
      LEAD_OUTREACH_LAUNCHER: '1',
      LEAD_OUTREACH_UPDATE_STATUS: join(rootDir, 'update-status.json'),
    },
  });
}

function isChildExited(child) {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child, timeoutMs) {
  if (isChildExited(child)) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveExit(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

/** Forcefully terminates a child process and waits for it to exit. */
export async function killChild(child, forceTimeoutMs = 5_000) {
  if (isChildExited(child)) return;
  try {
    child.kill();
  } catch {
    return;
  }
  const exited = await waitForExit(child, forceTimeoutMs);
  if (!exited && !isChildExited(child)) {
    try {
      child.kill('SIGKILL');
    } catch {
      return;
    }
    await waitForExit(child, 2_000);
  }
}

/** Sends { type: 'shutdown' } over IPC, waits up to timeoutMs, then kills the child. */
export async function shutdownChild(child, timeoutMs = SHUTDOWN_TIMEOUT_MS) {
  if (isChildExited(child)) return;
  if (child.connected) {
    try {
      child.send({ type: 'shutdown' });
    } catch {
      // Fall through to wait/kill if IPC channel is already closing.
    }
  }
  const exited = await waitForExit(child, timeoutMs);
  if (!exited) {
    await killChild(child);
  }
}

/** Polls GET http://127.0.0.1:<port>/api/health until 200, child exit, or timeout. */
export async function waitForHealth({
  port,
  child,
  intervalMs = HEALTH_INTERVAL_MS,
  timeoutMs = HEALTH_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${port}/api/health`;

  while (Date.now() < deadline) {
    if (child && isChildExited(child)) return false;

    const remaining = Math.max(1, deadline - Date.now());
    try {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(Math.min(5_000, remaining)),
      });
      if (res.status === 200) return true;
    } catch {
      // Server not ready yet; retry after interval.
    }

    if (child && isChildExited(child)) return false;
    const waitMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
    if (waitMs <= 0) break;

    if (child) {
      const exited = await waitForExit(child, waitMs);
      if (exited) return false;
    } else {
      await sleep(waitMs);
    }
  }
  return false;
}

/** Creates a controllable launcher instance for runtime and tests. */
export function createLauncher(options = {}) {
  const env = options.env ?? process.env;
  const rootDir = options.rootDir ?? getRootDir(env);
  const dataDir = options.dataDir ?? getDataDir(env);
  const port = options.port ?? getPort(env);
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const releasesUrl = options.releasesUrl ?? (env.LEAD_OUTREACH_RELEASES_URL || DEFAULT_RELEASES_URL);
  const checkIntervalMs = options.checkIntervalMs ?? CHECK_INTERVAL_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const healthIntervalMs = options.healthIntervalMs ?? HEALTH_INTERVAL_MS;
  const healthTimeoutMs = options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  const crashWindowMs = options.crashWindowMs ?? CRASH_WINDOW_MS;
  const maxCrashes = options.maxCrashes ?? MAX_CRASHES_IN_WINDOW;
  const restartDelayMs = options.restartDelayMs ?? RESTART_DELAY_MS;
  const tarCommand = options.tarCommand ?? resolveTarCommand(process.platform, env);
  const silentChild = options.silentChild ?? false;
  const checkOnStart = options.checkOnStart ?? true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((msg) => console.log(`[launcher] ${msg}`));
  const logError = options.logError ?? ((msg) => console.error(`[launcher] ${msg}`));
  const onGiveUp = options.onGiveUp ?? (() => {});

  let state = null;
  let status = null;
  let activeChild = null;
  let crashTimestamps = [];
  let updateInProgress = false;
  let switching = false;
  let shuttingDown = false;
  let gaveUp = false;
  let checkTimer = null;
  let restartTimer = null;
  let initialCheckPromise = null;

  function persistStatus(patch) {
    status = {
      current: state.current,
      checkedAt: status?.checkedAt ?? null,
      latest: status?.latest ?? null,
      state: status?.state ?? 'idle',
      error: status?.error ?? null,
      rejected: [...state.rejected],
      autoUpdate: readAutoUpdateSetting(dataDir),
      ...patch,
    };
    writeUpdateStatus(rootDir, status);
    return status;
  }

  /** Runs a check and never rejects: an unhandled rejection would kill the launcher (and the server with it). */
  function runCheck() {
    return checkForUpdates().catch((err) => {
      logError(`Controllo aggiornamenti non riuscito: ${err instanceof Error ? err.message : String(err)}`);
      return { outcome: 'error', error: err };
    });
  }

  function attachChildHandlers(child) {
    // Without a listener a spawn/IPC failure is an uncaught 'error' event.
    child.on('error', (err) => {
      logError(`Errore del processo server: ${err instanceof Error ? err.message : String(err)}`);
    });
    child.on('message', (msg) => {
      if (msg && typeof msg === 'object' && msg.type === 'check-updates') {
        void runCheck();
      }
    });

    child.on('exit', (code, signal) => {
      if (shuttingDown || switching || child !== activeChild) return;

      const { timestamps, exceeded } = recordCrash(crashTimestamps, Date.now(), crashWindowMs, maxCrashes);
      crashTimestamps = timestamps;

      if (exceeded) {
        gaveUp = true;
        clearTimers();
        const reason = `Il server si è arrestato ${maxCrashes} volte in ${Math.round(crashWindowMs / 60_000)} minuti. Avvio interrotto.`;
        logError(reason);
        persistStatus({ state: 'error', error: reason });
        onGiveUp(reason);
        return;
      }

      const detail = signal ? `segnale ${signal}` : `codice ${code}`;
      logError(`Il server si è chiuso in modo imprevisto (${detail}). Riavvio...`);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (shuttingDown || switching || gaveUp) return;
        launchCurrent();
      }, restartDelayMs);
    });
  }

  function launchCurrent() {
    log(`Avvio versione ${state.current}...`);
    const child = spawnServer(rootDir, state.current, { env, silent: silentChild });
    activeChild = child;
    attachChildHandlers(child);
    return child;
  }

  function clearTimers() {
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  async function checkForUpdates() {
    if (updateInProgress || shuttingDown || gaveUp) {
      return { outcome: 'skipped', reason: updateInProgress ? 'in-progress' : 'stopped' };
    }
    updateInProgress = true;
    const checkedAt = new Date().toISOString();

    try {
      const autoUpdate = readAutoUpdateSetting(dataDir);
      persistStatus({ state: 'checking', error: null, autoUpdate });

      let release;
      try {
        release = await fetchLatestRelease({ releasesUrl, fetchImpl });
      } catch (err) {
        const msg = `errore di rete nel controllo aggiornamenti: ${err instanceof Error ? err.message : String(err)}`;
        logError(msg);
        persistStatus({ state: 'error', checkedAt, error: msg, autoUpdate });
        return { outcome: 'network-error', error: err };
      }

      const selected = selectReleaseAssets(release);
      if (!selected) {
        persistStatus({ state: 'idle', checkedAt, error: null, autoUpdate });
        return { outcome: 'ignored' };
      }

      const { version: releaseVersion, zipAsset, sha256Asset } = selected;

      if (!isNewerVersion(releaseVersion, state.current)) {
        persistStatus({ state: 'idle', checkedAt, latest: releaseVersion, error: null, autoUpdate });
        return { outcome: 'up-to-date', version: releaseVersion };
      }

      if (state.rejected.includes(releaseVersion)) {
        log(`Versione ${releaseVersion} scartata in precedenza: saltata.`);
        persistStatus({ state: 'idle', checkedAt, latest: releaseVersion, error: null, autoUpdate });
        return { outcome: 'rejected', version: releaseVersion };
      }

      const autoUpdateNow = readAutoUpdateSetting(dataDir);
      if (!autoUpdateNow) {
        log(`Nuova versione ${releaseVersion} disponibile (aggiornamenti automatici disattivati).`);
        persistStatus({
          state: 'idle',
          checkedAt,
          latest: releaseVersion,
          error: null,
          autoUpdate: false,
        });
        return { outcome: 'auto-update-disabled', version: releaseVersion };
      }

      const nodeMajor = Number.parseInt(String(nodeVersion).split('.')[0], 10);
      if (!(nodeMajor >= MIN_NODE_MAJOR)) {
        const msg = `Node ${nodeVersion} non è supportato: serve Node ${MIN_NODE_MAJOR} o successivo`;
        logError(`Aggiornamento a ${releaseVersion} non possibile: ${msg}.`);
        persistStatus({ state: 'error', checkedAt, latest: releaseVersion, error: msg, autoUpdate: true });
        return { outcome: 'unsupported-node', version: releaseVersion };
      }

      if (!zipAsset) {
        const msg = `nessun pacchetto per Windows nella versione ${releaseVersion}`;
        logError(`Aggiornamento a ${releaseVersion} non possibile: ${msg}.`);
        persistStatus({ state: 'error', checkedAt, latest: releaseVersion, error: msg, autoUpdate: true });
        return { outcome: 'no-asset', version: releaseVersion };
      }

      if (!sha256Asset) {
        const msg = `checksum SHA-256 mancante per la versione ${releaseVersion}`;
        logError(`Aggiornamento a ${releaseVersion} annullato: ${msg}.`);
        persistStatus({ state: 'error', checkedAt, latest: releaseVersion, error: msg, autoUpdate: true });
        return { outcome: 'no-sha-asset', version: releaseVersion };
      }

      const downloadsDir = join(rootDir, 'downloads');
      const zipPath = join(downloadsDir, zipAsset.name);
      const shaPath = join(downloadsDir, sha256Asset.name);

      persistStatus({ state: 'downloading', checkedAt, latest: releaseVersion, error: null, autoUpdate: true });
      log(`Scaricamento versione ${releaseVersion}...`);

      try {
        await downloadFile(zipAsset.browser_download_url, zipPath, { fetchImpl });
        await downloadFile(sha256Asset.browser_download_url, shaPath, { fetchImpl });
      } catch (err) {
        rmSync(zipPath, { force: true });
        rmSync(shaPath, { force: true });
        const msg = `errore durante il download della versione ${releaseVersion}: ${err instanceof Error ? err.message : String(err)}`;
        logError(msg);
        persistStatus({ state: 'error', checkedAt, latest: releaseVersion, error: msg, autoUpdate: true });
        return { outcome: 'download-error', error: err };
      }

      const expectedSha = readFileSync(shaPath, 'utf8');
      const shaOk = await verifyFileSha256(zipPath, expectedSha);
      if (!shaOk) {
        rmSync(zipPath, { force: true });
        rmSync(shaPath, { force: true });
        const msg = `verifica SHA-256 fallita per la versione ${releaseVersion}`;
        logError(`Aggiornamento annullato: ${msg}.`);
        persistStatus({ state: 'error', checkedAt, latest: releaseVersion, error: msg, autoUpdate: true });
        return { outcome: 'sha-mismatch', version: releaseVersion };
      }

      // Re-check autoUpdate before switching in case it was disabled while downloading.
      if (!readAutoUpdateSetting(dataDir)) {
        rmSync(zipPath, { force: true });
        rmSync(shaPath, { force: true });
        persistStatus({
          state: 'idle',
          checkedAt,
          latest: releaseVersion,
          error: null,
          autoUpdate: false,
        });
        return { outcome: 'auto-update-disabled', version: releaseVersion };
      }

      persistStatus({ state: 'installing', checkedAt, latest: releaseVersion, error: null, autoUpdate: true });
      log(`Installazione versione ${releaseVersion}...`);

      let extractedDir;
      try {
        extractedDir = await extractZipToVersion(rootDir, zipPath, releaseVersion, { tarCommand });
      } catch (err) {
        const msg = `errore durante l'estrazione della versione ${releaseVersion}: ${err instanceof Error ? err.message : String(err)}`;
        logError(msg);
        persistStatus({ state: 'error', checkedAt, latest: releaseVersion, error: msg, autoUpdate: true });
        return { outcome: 'extract-error', error: err };
      } finally {
        rmSync(zipPath, { force: true });
        rmSync(shaPath, { force: true });
      }

      const oldVersion = state.current;
      switching = true;
      try {
        await shutdownChild(activeChild, shutdownTimeoutMs);
        activeChild = null;
        if (shuttingDown) return { outcome: 'skipped', reason: 'stopped' };

        try {
          const backupPath = backupDatabase(dataDir, releaseVersion);
          if (backupPath) log(`Backup database salvato in ${backupPath}.`);
        } catch (err) {
          logError(`Avviso: backup database non riuscito: ${err instanceof Error ? err.message : String(err)}`);
        }

        const newChild = spawnServer(rootDir, releaseVersion, { env, silent: silentChild });
        activeChild = newChild;
        attachChildHandlers(newChild);

        const healthy = await waitForHealth({
          port,
          child: newChild,
          intervalMs: healthIntervalMs,
          timeoutMs: healthTimeoutMs,
          fetchImpl,
        });

        if (shuttingDown) {
          await shutdownChild(newChild, shutdownTimeoutMs);
          return { outcome: 'skipped', reason: 'stopped' };
        }

        if (healthy && !isChildExited(newChild)) {
          state = {
            current: releaseVersion,
            previous: oldVersion,
            rejected: state.rejected,
          };
          writeCurrentState(rootDir, state);
          crashTimestamps = [];

          try {
            const updatedFiles = syncLauncherFiles(rootDir, extractedDir);
            if (updatedFiles.length > 0) {
              log(`Launcher aggiornato (${updatedFiles.join(', ')}): avrà effetto al prossimo avvio.`);
            }
          } catch (err) {
            logError(`Avviso: aggiornamento dei file del launcher non riuscito: ${err instanceof Error ? err.message : String(err)}`);
          }

          try {
            pruneOldVersions(rootDir, [state.current, state.previous]);
          } catch (err) {
            logError(`Avviso: pulizia versioni precedenti non riuscita: ${err instanceof Error ? err.message : String(err)}`);
          }
          switching = false;

          persistStatus({
            current: releaseVersion,
            checkedAt,
            latest: releaseVersion,
            state: 'idle',
            error: null,
            rejected: [...state.rejected],
            autoUpdate: readAutoUpdateSetting(dataDir),
          });
          log(`Aggiornato alla versione ${releaseVersion}.`);
          return { outcome: 'updated', from: oldVersion, to: releaseVersion };
        }

        // Rollback on health check failure.
        await killChild(newChild);
        activeChild = null;
        rmSync(join(rootDir, 'versions', releaseVersion), { recursive: true, force: true });

        if (!state.rejected.includes(releaseVersion)) {
          state = {
            ...state,
            rejected: [...state.rejected, releaseVersion],
          };
          writeCurrentState(rootDir, state);
        }

        const restoredChild = spawnServer(rootDir, oldVersion, { env, silent: silentChild });
        activeChild = restoredChild;
        attachChildHandlers(restoredChild);
        switching = false;

        await waitForHealth({
          port,
          child: restoredChild,
          intervalMs: healthIntervalMs,
          timeoutMs: healthTimeoutMs,
          fetchImpl,
        });

        const msg = `la versione ${releaseVersion} non è partita: tornati alla ${oldVersion}`;
        logError(msg);
        persistStatus({
          current: oldVersion,
          checkedAt,
          latest: releaseVersion,
          state: 'error',
          error: msg,
          rejected: [...state.rejected],
          autoUpdate: readAutoUpdateSetting(dataDir),
        });
        return { outcome: 'rolled-back', failedVersion: releaseVersion, restoredVersion: oldVersion };
      } catch (err) {
        // Unexpected failure while switching: put the server of the recorded version back.
        const msg = `aggiornamento a ${releaseVersion} non riuscito: ${err instanceof Error ? err.message : String(err)}`;
        logError(msg);
        if (!shuttingDown && !gaveUp) {
          await killChild(activeChild);
          activeChild = null;
          launchCurrent();
        }
        persistStatus({ state: 'error', checkedAt, latest: releaseVersion, error: msg, autoUpdate: true });
        return { outcome: 'switch-error', error: err };
      } finally {
        switching = false;
      }
    } finally {
      updateInProgress = false;
    }
  }

  async function start() {
    state = readCurrentState(rootDir);
    persistStatus({
      current: state.current,
      checkedAt: null,
      latest: null,
      state: 'idle',
      error: null,
      rejected: [...state.rejected],
      autoUpdate: readAutoUpdateSetting(dataDir),
    });

    const child = launchCurrent();
    const healthy = await waitForHealth({
      port,
      child,
      intervalMs: healthIntervalMs,
      timeoutMs: healthTimeoutMs,
      fetchImpl,
    });

    if (shuttingDown || gaveUp) return { healthy: false };

    if (healthy) {
      log(`Server attivo sulla porta ${port} (versione ${state.current}).`);
      if (checkOnStart) {
        initialCheckPromise = runCheck();
      }
    } else {
      logError(`Avviso: il server (versione ${state.current}) non ha risposto a /api/health entro il tempo previsto.`);
    }

    if (checkIntervalMs > 0 && !shuttingDown && !gaveUp) {
      checkTimer = setInterval(() => {
        void runCheck();
      }, checkIntervalMs);
    }

    return { healthy };
  }

  async function stop() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimers();
    const child = activeChild;
    activeChild = null;
    if (child) {
      log('Chiusura del server in corso...');
      await shutdownChild(child, shutdownTimeoutMs);
    }
  }

  return {
    start,
    stop,
    checkForUpdates,
    getChild: () => activeChild,
    getState: () => state,
    getStatus: () => status,
    getInitialCheckPromise: () => initialCheckPromise,
  };
}

/** Checks whether the current module is being executed directly via node. */
export function isDirectExecution(metaUrl = import.meta.url, argv1 = process.argv[1], platform = process.platform) {
  if (!argv1) return false;
  const selfPath = resolve(fileURLToPath(metaUrl));
  const entryPath = resolve(argv1);
  if (platform === 'win32') {
    return selfPath.toLowerCase() === entryPath.toLowerCase();
  }
  return selfPath === entryPath;
}

/** CLI entry point when launcher.mjs is run directly. */
export async function main() {
  const launcher = createLauncher({
    onGiveUp: () => {
      process.exit(1);
    },
  });

  let stopping = false;
  const handleSignal = () => {
    if (stopping) return;
    stopping = true;
    void launcher.stop().then(() => process.exit(0));
  };

  process.on('unhandledRejection', (err) => {
    console.error(`[launcher] Errore non gestito: ${err instanceof Error ? err.message : String(err)}`);
  });
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  try {
    await launcher.start();
  } catch (err) {
    console.error(`[launcher] Impossibile avviare Lead Outreach: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (isDirectExecution()) {
  void main();
}
