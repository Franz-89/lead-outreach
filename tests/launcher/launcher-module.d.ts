declare module '*/launcher/launcher.mjs' {
  import type { ChildProcess } from 'node:child_process';

  export const DEFAULT_PORT: number;
  export const DEFAULT_RELEASES_URL: string;
  export const USER_AGENT: string;
  export const CHECK_INTERVAL_MS: number;
  export const SHUTDOWN_TIMEOUT_MS: number;
  export const HEALTH_INTERVAL_MS: number;
  export const HEALTH_TIMEOUT_MS: number;
  export const CRASH_WINDOW_MS: number;
  export const MAX_CRASHES_IN_WINDOW: number;
  export const RESTART_DELAY_MS: number;
  export const DB_FILENAME: string;

  export interface CurrentState {
    current: string;
    previous: string | null;
    rejected: string[];
  }

  export interface UpdateStatus {
    current: string;
    checkedAt: string | null;
    latest: string | null;
    state: 'idle' | 'checking' | 'downloading' | 'installing' | 'error';
    error: string | null;
    rejected: string[];
    autoUpdate: boolean;
  }

  export interface ReleaseAsset {
    name: string;
    browser_download_url: string;
  }

  export interface GithubRelease {
    tag_name: string;
    draft?: boolean;
    prerelease?: boolean;
    assets?: ReleaseAsset[];
  }

  export interface SelectedAssets {
    version: string;
    zipAsset: ReleaseAsset | null;
    sha256Asset: ReleaseAsset | null;
  }

  export interface LauncherOptions {
    env?: NodeJS.ProcessEnv;
    rootDir?: string;
    dataDir?: string;
    port?: number;
    abi?: string;
    nodeVersion?: string;
    releasesUrl?: string;
    checkIntervalMs?: number;
    shutdownTimeoutMs?: number;
    healthIntervalMs?: number;
    healthTimeoutMs?: number;
    crashWindowMs?: number;
    maxCrashes?: number;
    restartDelayMs?: number;
    tarCommand?: string;
    silentChild?: boolean;
    checkOnStart?: boolean;
    fetchImpl?: typeof fetch;
    log?: (msg: string) => void;
    logError?: (msg: string) => void;
    onGiveUp?: (reason: string) => void;
  }

  export interface LauncherController {
    start(): Promise<{ healthy: boolean }>;
    stop(): Promise<void>;
    checkForUpdates(): Promise<{ outcome: string; [key: string]: unknown }>;
    getChild(): ChildProcess | null;
    getState(): CurrentState | null;
    getStatus(): UpdateStatus | null;
    getInitialCheckPromise(): Promise<{ outcome: string; [key: string]: unknown }> | null;
  }

  export function getRootDir(env?: NodeJS.ProcessEnv): string;
  export function getDataDir(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
  export function getPort(env?: NodeJS.ProcessEnv): number;
  export function resolveTarCommand(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string;
  export function readAutoUpdateSetting(dataDirPath: string): boolean;
  export function writeFileAtomic(filePath: string, content: string | Buffer): void;
  export function normalizeVersion(tag: string): string;
  export function parseSemver(version: string): [number, number, number] | null;
  export function compareSemver(a: string, b: string): -1 | 0 | 1;
  export function isNewerVersion(candidate: string, current: string): boolean;
  export function expectedAssetName(version: string, abi?: string): string;
  export function selectReleaseAssets(release: unknown, abi?: string): SelectedAssets | null;
  export function fetchLatestRelease(opts?: {
    releasesUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }): Promise<GithubRelease>;
  export function readCurrentState(rootDir: string): CurrentState;
  export function writeCurrentState(rootDir: string, state: CurrentState): void;
  export function writeUpdateStatus(rootDir: string, status: UpdateStatus): void;
  export function readUpdateStatus(rootDir: string): UpdateStatus | null;
  export function parseSha256Text(text: string): string | null;
  export function computeFileSha256(filePath: string): Promise<string>;
  export function verifyFileSha256(filePath: string, expectedHex: string): Promise<boolean>;
  export function downloadFile(
    url: string,
    destPath: string,
    opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
  ): Promise<void>;
  export function extractZipToVersion(
    rootDir: string,
    zipPath: string,
    version: string,
    opts?: { tarCommand?: string },
  ): Promise<string>;
  export function backupDatabase(dataDirPath: string, version: string, now?: Date): string | null;
  export function syncLauncherFiles(rootDir: string, versionDir: string): string[];
  export function pruneOldVersions(rootDir: string, keepVersions: Array<string | null | undefined>): string[];
  export function recordCrash(
    timestamps: number[],
    now: number,
    windowMs?: number,
    maxCrashes?: number,
  ): { timestamps: number[]; exceeded: boolean };
  export function spawnServer(
    rootDir: string,
    version: string,
    opts?: { env?: NodeJS.ProcessEnv; silent?: boolean },
  ): ChildProcess;
  export function killChild(child: ChildProcess | null, forceTimeoutMs?: number): Promise<void>;
  export function shutdownChild(child: ChildProcess | null, timeoutMs?: number): Promise<void>;
  export function waitForHealth(opts: {
    port: number;
    child?: ChildProcess | null;
    intervalMs?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }): Promise<boolean>;
  export function createLauncher(options?: LauncherOptions): LauncherController;
  export function isDirectExecution(metaUrl?: string, argv1?: string, platform?: NodeJS.Platform): boolean;
  export function main(): Promise<void>;
}
