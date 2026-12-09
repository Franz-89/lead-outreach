// Builds the Windows release package. Run after `npm run build` and `npm prune --omit=dev`.
// Usage: node scripts/package-release.mjs [<tag>] [--dry-run]
// The tag can also come from GITHUB_REF_NAME; it must equal `v<version>` of package.json, or `v<version>-<suffix>`
// for a test prerelease (the launcher never installs prereleases).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const tag = args.find((a) => !a.startsWith('--')) ?? process.env.GITHUB_REF_NAME ?? '';

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const entries = ['dist', 'node_modules', 'drizzle', 'package.json', 'launcher/launcher.mjs', 'launcher/start.cmd'];
const zipName = `lead-outreach-v${version}-win-x64.zip`;
const outDir = join(root, 'release');

if (tag && tag !== `v${version}` && !tag.startsWith(`v${version}-`)) {
  console.error(`Tag "${tag}" does not match package.json version (expected "v${version}").`);
  process.exit(1);
}
if (!tag && !dryRun) {
  console.warn('No tag given (argument or GITHUB_REF_NAME): skipping the tag/version check.');
}

const missing = entries.filter((e) => !existsSync(join(root, e)));

if (dryRun) {
  console.log(`[dry-run] package: ${join(outDir, zipName)}`);
  console.log(`[dry-run] checksum: ${join(outDir, zipName)}.sha256`);
  for (const e of entries) console.log(`[dry-run]   ${missing.includes(e) ? 'MISSING' : 'ok     '} ${e}`);
  process.exit(missing.length ? 2 : 0);
}

if (missing.length) {
  console.error(`Missing from the repo: ${missing.join(', ')}. Run "npm run build" and "npm prune --omit=dev" first.`);
  process.exit(1);
}

const stage = mkdtempSync(join(tmpdir(), 'lead-outreach-pkg-'));
try {
  for (const e of entries) cpSync(join(root, e), join(stage, e), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const zipPath = join(outDir, zipName);
  rmSync(zipPath, { force: true });
  const contents = ['dist', 'node_modules', 'drizzle', 'package.json', 'launcher'];
  if (has7zip()) {
    // 7-Zip (preinstalled on GitHub's Windows runners): System32 tar.exe crashes there on the large node_modules tree.
    execFileSync('7z', ['a', '-tzip', '-mx=7', zipPath, ...contents], { cwd: stage, stdio: 'inherit' });
  } else {
    // Windows bsdtar: -a picks the zip format from the extension.
    // Prefer System32 bsdtar: a GNU tar earlier on PATH (Git for Windows) would not write a zip.
    const bsdtar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(process.platform === 'win32' && existsSync(bsdtar) ? bsdtar : 'tar', ['-a', '-cf', zipPath, '-C', stage, ...contents], {
      stdio: 'inherit',
    });
  }
  const hash = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
  writeFileSync(`${zipPath}.sha256`, `${hash}  ${zipName}\n`);
  console.log(`Created ${zipPath}\nSHA-256 ${hash}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}

function has7zip() {
  try {
    execFileSync('7z', ['i'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
