import { execFileSync } from 'node:child_process';
import path from 'node:path';

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') {
    return;
  }

  // If an official Apple signing certificate is configured, let electron-builder handle signing.
  if (process.env.CSC_LINK || process.env.CSC_NAME) {
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);

  // Clear any extended attributes (e.g. quarantine/provenance) before ad-hoc signing
  execFileSync('xattr', ['-cr', appPath], { stdio: 'inherit' });

  // Apply ad-hoc signature so macOS arm64 bundle signature validation succeeds
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });

  // Verify the resulting bundle signature strictly
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
}
