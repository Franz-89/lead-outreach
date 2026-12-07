import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ZodType } from 'zod';
import { extractFirstJsonObject } from './json.js';

export type AiProvider = 'claude' | 'codex';

export class AiUnavailableError extends Error {
  override name = 'AiUnavailableError';
}
export class AiTimeoutError extends Error {
  override name = 'AiTimeoutError';
}
export class AiBadOutputError extends Error {
  override name = 'AiBadOutputError';
}

/** A command to spawn. `{tmp}` in any arg is replaced by the per-call empty temp directory. */
export interface CommandSpec {
  file: string;
  args: string[];
}

/**
 * Flags verified on this PC with `claude --help` (Claude Code 2.1.319) and `codex exec --help`
 * (codex-cli 0.167.0). The prompt (untrusted email text) ALWAYS goes via stdin, never argv.
 *
 * claude:
 *   -p                       non-interactive; reads the prompt from stdin
 *   --output-format json     single JSON envelope, the model text is in `result`
 *   --tools ""               disables ALL built-in tools (no files, no shell, no web)
 *   --strict-mcp-config      only MCP servers from --mcp-config are used; none is given, so no MCP
 *   --safe-mode              disables CLAUDE.md, skills, plugins, hooks, MCP servers, custom commands
 *   --disable-slash-commands disables skills and commands
 *   --no-session-persistence nothing is written to the session history
 * codex:
 *   exec ... -s read-only    read-only sandbox, in an empty temp dir given with -C
 *   --skip-git-repo-check    the temp dir is not a git repo
 *   --ephemeral              no session files persisted
 *   -c mcp_servers={}        override: no MCP servers from the user's config.toml
 *   -o {tmp}/out.txt         last agent message is written there
 *   -                        read the instructions from stdin
 *
 * Known limitation: the codex read-only sandbox still lets the model READ absolute paths outside
 * the temp dir (it cannot write or run network tools). claude is therefore the default provider.
 */
export const DEFAULT_COMMANDS: Record<AiProvider, CommandSpec> = {
  claude: {
    file: 'claude',
    args: [
      '-p',
      '--output-format', 'json',
      '--tools', '',
      '--strict-mcp-config',
      '--safe-mode',
      '--disable-slash-commands',
      '--no-session-persistence',
    ],
  },
  codex: {
    file: 'codex',
    args: [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-c', 'mcp_servers={}',
      '-s', 'read-only',
      '-C', '{tmp}',
      '-o', '{tmp}/out.txt',
      '-',
    ],
  },
};

export interface RunOptions {
  timeoutMs?: number;
  /** Maximum number of attempts for malformed output (spec: "two attempts"). Timeouts are never retried. */
  retries?: number;
}

export interface AiRunnerOptions {
  /** Overrides the command line (tests point this at tests/fixtures/fake-ai.mjs). */
  command?: CommandSpec;
}

interface ProcResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Removes `dir`; never throws (EBUSY / antivirus locks must not mask the real result). */
export async function removeDirBestEffort(dir: string, rmFn: typeof rm = rm): Promise<void> {
  for (let i = 0; i < 2; i++) {
    try {
      await rmFn(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch {
      // swallow; retry once, then give up
    }
  }
}

const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|API_KEY)/i;
const OWN_AUTH_PREFIXES: Record<AiProvider, string[]> = {
  claude: ['ANTHROPIC_', 'CLAUDE_'],
  codex: ['OPENAI_', 'CODEX_'],
};

/** Environment for the child: inherited, minus secret-looking variables except the provider's own auth. */
export function buildChildEnv(provider: AiProvider, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const own = OWN_AUTH_PREFIXES[provider].some((p) => name.toUpperCase().startsWith(p));
    if (own || !SECRET_NAME.test(name)) out[name] = value;
  }
  return out;
}

export class AiRunner {
  private readonly command: CommandSpec;

  constructor(
    readonly provider: AiProvider,
    options: AiRunnerOptions = {},
  ) {
    this.command = options.command ?? DEFAULT_COMMANDS[provider];
  }

  async run<T>(prompt: string, schema: ZodType<T>, opts: RunOptions = {}): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const attempts = Math.max(1, opts.retries ?? 2);
    const tmp = await mkdtemp(path.join(tmpdir(), 'lead-outreach-ai-'));
    try {
      let currentPrompt = prompt;
      let lastError = 'no output';
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const text = await this.callOnce(currentPrompt, tmp, timeoutMs);
        const json = extractFirstJsonObject(text);
        if (json === undefined) {
          lastError = 'the reply contains no JSON object';
        } else {
          const parsed = schema.safeParse(json);
          if (parsed.success) return parsed.data;
          lastError = parsed.error.message;
        }
        currentPrompt =
          `${prompt}\n\nYour previous reply was rejected: ${lastError}\n` +
          'Reply again with ONLY a single valid JSON object that matches the requested format.';
      }
      throw new AiBadOutputError(`AI output rejected after ${attempts} attempt(s): ${lastError}`);
    } finally {
      await removeDirBestEffort(tmp);
    }
  }

  private async callOnce(prompt: string, tmp: string, timeoutMs: number): Promise<string> {
    const args = this.command.args.map((a) => a.replaceAll('{tmp}', tmp));
    const res = await runProcess(this.command.file, args, prompt, tmp, timeoutMs, buildChildEnv(this.provider));
    const failure = `${res.stderr}\n${res.stdout}`;
    if (res.code !== 0) {
      if (/log\s?in|not authenticated|unauthori[sz]ed|authentication|api key/i.test(failure)) {
        throw new AiUnavailableError(`${this.provider} is not authenticated: ${failure.trim().slice(0, 300)}`);
      }
      return ''; // counts as bad output, will be retried and finally reported
    }
    if (this.provider === 'codex' || args.some((a) => a.endsWith('out.txt'))) {
      const outFile = path.join(tmp, 'out.txt');
      if (existsSync(outFile)) return readFile(outFile, 'utf8');
    }
    return unwrapClaudeEnvelope(res.stdout);
  }
}

/** `claude --output-format json` prints an envelope `{type:"result", result:"<model text>", is_error}`. */
export function unwrapClaudeEnvelope(stdout: string): string {
  try {
    const env: unknown = JSON.parse(stdout);
    if (env && typeof env === 'object' && (env as { type?: unknown }).type === 'result') {
      const { result, is_error } = env as { result?: unknown; is_error?: unknown };
      if (is_error === true) {
        const msg = typeof result === 'string' ? result : 'unknown error';
        if (/log\s?in|not authenticated|unauthori[sz]ed|api key/i.test(msg)) {
          throw new AiUnavailableError(`claude is not authenticated: ${msg.slice(0, 300)}`);
        }
        return '';
      }
      if (typeof result === 'string') return result;
    }
  } catch (e) {
    if (e instanceof AiUnavailableError) throw e;
  }
  return stdout;
}

export async function checkAi(
  provider: AiProvider,
  options: AiRunnerOptions & { versionArgs?: string[] } = {},
): Promise<{ ok: boolean; version?: string; error?: string }> {
  const file = options.command?.file ?? DEFAULT_COMMANDS[provider].file;
  const args = options.versionArgs ?? ['--version'];
  try {
    const res = await runProcess(file, args, '', tmpdir(), 20_000, buildChildEnv(provider));
    if (res.code !== 0) return { ok: false, error: (res.stderr || res.stdout).trim().slice(0, 300) };
    return { ok: true, version: res.stdout.trim().split(/\r?\n/)[0] };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Resolves a command name via PATH (+ PATHEXT on Windows). Names that contain a path separator
 * are used as they are. Returns undefined when nothing is found.
 */
export function resolveCommand(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
    : [''];
  const dirs = /[\\/]/.test(name) ? [''] : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = dir ? path.join(dir, name + ext) : name + ext;
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
      // On Windows an extensionless file (npm's sh shim) cannot be spawned; require a real extension.
      if (isWin && !path.extname(candidate)) continue;
      return candidate;
    }
  }
  return undefined;
}

export function quoteForCmd(arg: string): string {
  if (/["%^!]/.test(arg)) throw new Error(`Unsafe argument for cmd.exe: ${arg}`);
  return /[\s&|<>()]/.test(arg) || arg === '' ? `"${arg}"` : arg;
}

function runProcess(
  command: string,
  args: string[],
  stdin: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<ProcResult> {
  const resolved = resolveCommand(command);
  if (!resolved) {
    return Promise.reject(new AiUnavailableError(`Command not found: ${command}`));
  }
  const isWin = process.platform === 'win32';
  const isShim = isWin && /\.(cmd|bat)$/i.test(resolved);

  let child: ChildProcess;
  if (isShim) {
    // INVARIANT: a .cmd/.bat shim can only run through cmd.exe, which re-parses the line. That is
    // safe here ONLY because every argv element is a constant or app-generated (temp dir path,
    // fixed flags). The prompt (untrusted text) is ALWAYS written to stdin and never put in argv.
    const line = `"${[resolved, ...args].map(quoteForCmd).join(' ')}"`;
    child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  } else {
    child = spawn(resolved, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !isWin, // own process group so the whole tree can be killed on POSIX
    });
  }

  return new Promise<ProcResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // do not wait forever for a stubborn exit event
      setTimeout(() => done(() => reject(new AiTimeoutError(`AI command timed out after ${timeoutMs} ms`))), 2000).unref();
    }, timeoutMs);

    child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.stdin?.on('error', () => {}); // EPIPE if the child exits before reading
    child.on('error', (err: NodeJS.ErrnoException) => {
      done(() =>
        reject(
          err.code === 'ENOENT'
            ? new AiUnavailableError(`Command not found: ${command}`)
            : err,
        ),
      );
    });
    child.on('close', (code) => {
      done(() =>
        timedOut
          ? reject(new AiTimeoutError(`AI command timed out after ${timeoutMs} ms`))
          : resolve({ stdout, stderr, code }),
      );
    });
    child.stdin?.end(stdin);
  });
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {
      // ignore: the 2 s fallback in runProcess rejects with AiTimeoutError anyway
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}
