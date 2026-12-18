import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const CODEX_WIN_SPEC = '@openai/codex@0.172.0-win32-x64';
const WIN_PKG_DIR = path.join(ROOT, 'node_modules', '@openai', 'codex-win32-x64');
const WIN_CODEX_EXE = path.join(
  WIN_PKG_DIR,
  'vendor',
  'x86_64-pc-windows-msvc',
  'bin',
  'codex.exe',
);

function main() {
  if (fs.existsSync(WIN_CODEX_EXE)) {
    process.stdout.write(`[prepare-win-codex] Found Windows Codex binary at ${WIN_CODEX_EXE}\n`);
    return;
  }

  process.stdout.write(
    `[prepare-win-codex] Windows Codex binary not found locally; attempting to fetch ${CODEX_WIN_SPEC}...\n`,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-win-codex-'));
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const tarballName = execFileSync(
      npmBin,
      ['pack', CODEX_WIN_SPEC, '--pack-destination', tmpDir],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
      .trim()
      .split('\n')
      .pop();

    if (!tarballName) {
      throw new Error('npm pack did not return a tarball filename');
    }

    const tarballPath = path.join(tmpDir, tarballName);
    fs.mkdirSync(WIN_PKG_DIR, { recursive: true });
    execFileSync('tar', ['-xzf', tarballPath, '-C', WIN_PKG_DIR, '--strip-components=1'], {
      stdio: 'inherit',
    });

    if (!fs.existsSync(WIN_CODEX_EXE)) {
      throw new Error(`Extracted package is missing ${WIN_CODEX_EXE}`);
    }
    process.stdout.write(`[prepare-win-codex] Ready: ${WIN_CODEX_EXE}\n`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      [
        `[prepare-win-codex] Failed to fetch ${CODEX_WIN_SPEC}: ${msg}`,
        'Tips:',
        '  1. On a Windows machine, run `npm ci && npm run dist:win` directly (npm installs @openai/codex-win32-x64 automatically).',
        '  2. For cross-building from macOS, ensure network access to npm registry so @openai/codex-win32-x64 can be downloaded.',
        '',
      ].join('\n'),
    );
    process.exit(1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
