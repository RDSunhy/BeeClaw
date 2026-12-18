import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(import.meta.dirname, '..');
const cacheDir = path.join(projectRoot, 'node_modules', '.cache');
const stampFile = path.join(cacheDir, 'beeclaw-native-abi.json');
const nativeAddonPath = path.join(
  projectRoot,
  'node_modules',
  'better-sqlite3',
  'build',
  'Release',
  'better_sqlite3.node',
);

function parseTarget() {
  const arg = process.argv.find((item) => item.startsWith('--target='));
  const target = arg ? arg.slice('--target='.length).trim() : '';
  if (target !== 'node' && target !== 'electron') {
    throw new Error('Usage: node scripts/ensure-native-abi.mjs --target=node|electron');
  }
  return target;
}

function readStamp() {
  if (!fs.existsSync(stampFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeStamp(payload) {
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(stampFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function runCommand(command, args) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function canLoadInCurrentNode() {
  if (!fs.existsSync(nativeAddonPath)) return false;
  try {
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    db.close();
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (
      msg.includes('NODE_MODULE_VERSION') ||
      msg.includes('ERR_DLOPEN_FAILED') ||
      msg.includes('was compiled against a different Node.js version')
    ) {
      return false;
    }
    return false;
  }
}

function getElectronVersion() {
  const electronPkgPath = path.join(projectRoot, 'node_modules', 'electron', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(electronPkgPath, 'utf8'));
  return String(pkg.version || '');
}

function main() {
  const target = parseTarget();
  const force = process.argv.includes('--force');
  const stamp = readStamp();

  if (target === 'node') {
    if (!force && canLoadInCurrentNode()) {
      writeStamp({
        target: 'node',
        nodeModulesVersion: process.versions.modules,
        arch: process.arch,
        platform: process.platform,
      });
      return;
    }
    process.stdout.write('[abi] Rebuilding better-sqlite3 for Node.js...\n');
    runCommand('npm', ['rebuild', 'better-sqlite3']);
    writeStamp({
      target: 'node',
      nodeModulesVersion: process.versions.modules,
      arch: process.arch,
      platform: process.platform,
    });
    return;
  }

  const electronVersion = getElectronVersion();
  const isElectronMatched =
    !force &&
    fs.existsSync(nativeAddonPath) &&
    stamp &&
    stamp.target === 'electron' &&
    stamp.electronVersion === electronVersion &&
    stamp.arch === process.arch &&
    stamp.platform === process.platform;

  if (isElectronMatched) {
    return;
  }

  // If currently loadable in Node, it definitely is NOT compiled for Electron unless ABI happens to match.
  // Always run electron-rebuild when stamp does not confirm Electron ABI.
  process.stdout.write(`[abi] Rebuilding better-sqlite3 for Electron ${electronVersion}...\n`);
  runCommand('npx', ['electron-rebuild', '-f', '-w', 'better-sqlite3']);
  writeStamp({
    target: 'electron',
    electronVersion,
    arch: process.arch,
    platform: process.platform,
  });
}

main();
