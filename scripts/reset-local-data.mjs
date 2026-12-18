import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isUnsafeTarget(targetPath, homeDir) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  return resolved === root || resolved === path.resolve(homeDir);
}

function collectCandidatePaths() {
  const homeDir = os.homedir();
  const customUserData = process.env.BEECLAW_USER_DATA_DIR?.trim();
  if (customUserData) {
    return [path.resolve(customUserData)];
  }

  if (process.platform === 'darwin') {
    return [
      path.join(homeDir, 'Library', 'Application Support', 'beeclaw'),
      path.join(homeDir, 'Library', 'Application Support', 'BeeClaw'),
      path.join(homeDir, 'Library', 'Logs', 'beeclaw'),
      path.join(homeDir, 'Library', 'Logs', 'BeeClaw'),
    ];
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return [path.join(appData, 'beeclaw'), path.join(appData, 'BeeClaw')];
  }

  const configBase = process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return [path.join(configBase, 'beeclaw'), path.join(configBase, 'BeeClaw')];
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const homeDir = os.homedir();
  const candidates = collectCandidatePaths();
  const seenRealPaths = new Set();
  const removed = [];
  const skippedMissing = [];

  for (const candidate of candidates) {
    if (isUnsafeTarget(candidate, homeDir)) {
      throw new Error(`Refusing to remove unsafe directory: ${candidate}`);
    }
    if (!fs.existsSync(candidate)) {
      skippedMissing.push(candidate);
      continue;
    }

    const canonical = fs.realpathSync.native
      ? fs.realpathSync.native(candidate)
      : fs.realpathSync(candidate);
    const dedupKey =
      process.platform === 'darwin' || process.platform === 'win32'
        ? canonical.toLowerCase()
        : canonical;
    if (seenRealPaths.has(dedupKey)) {
      continue;
    }
    seenRealPaths.add(dedupKey);

    if (!dryRun) {
      fs.rmSync(canonical, { recursive: true, force: true });
    }
    removed.push(canonical);
  }

  const prefix = dryRun ? '[reset:dry-run]' : '[reset]';
  if (removed.length === 0) {
    process.stdout.write(`${prefix} No local BeeClaw data or log directories found.\n`);
  } else {
    process.stdout.write(
      `${prefix} ${dryRun ? 'Would remove' : 'Removed'} ${removed.length} directory(s):\n`,
    );
    for (const dir of removed) {
      process.stdout.write(`  - ${dir}\n`);
    }
  }
  process.stdout.write(`${prefix} Untouched: ~/.codex and project repositories.\n`);
}

main();
