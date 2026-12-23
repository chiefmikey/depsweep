import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';

// npm only: pnpm and yarn run files from the repository (.pnpmfile.cjs,
// yarnPath) even with --ignore-scripts. --git and --allow-git stop a git
// dependency from doing the same through npm.
const INSTALL_COMMAND =
  'npm install --ignore-scripts --legacy-peer-deps --no-audit --no-fund --git=git --allow-git=none';

/** Install a cloned repository's dependencies without running any of its code */
export function installUntrustedProject(directory: string): void {
  // A project .npmrc can point npm at a program or a registry of its choosing
  rmSync(path.join(directory, '.npmrc'), { force: true });
  execSync(INSTALL_COMMAND, {
    cwd: directory,
    stdio: 'pipe',
    timeout: 300_000,
  });
}
