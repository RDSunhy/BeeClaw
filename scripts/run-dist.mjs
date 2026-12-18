import { spawnSync } from 'node:child_process';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dirname, '..');

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      ...extraEnv,
    },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const buildMac = args.has('--mac') || args.has('--all');
  const buildWin = args.has('--win') || args.has('--all');

  if (!buildMac && !buildWin) {
    process.stderr.write('Usage: node scripts/run-dist.mjs --mac | --win | --all\n');
    process.exit(1);
  }

  run('node', ['scripts/prepare-build-resources.mjs']);

  if (buildWin) {
    run('node', ['scripts/prepare-win-codex.mjs']);
  }

  run('npm', ['run', 'build']);

  const builderArgs = ['electron-builder', '--publish', 'never'];
  if (buildMac) builderArgs.push('--mac');
  if (buildWin) builderArgs.push('--win');

  run('npx', builderArgs, {
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  });

  if (buildWin && process.platform !== 'win32') {
    run('node', ['scripts/ensure-native-abi.mjs', '--target=electron', '--force']);
  }
}

main();
