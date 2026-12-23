import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { installUntrustedProject } from '../../src/remoteInstall';

describe('installUntrustedProject', () => {
  let directory: string;
  let marker: string;

  const write = (name: string, content: string, mode?: number) => {
    writeFileSync(path.join(directory, name), content, { mode });
  };

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'depsweep-hostile-'));
    marker = path.join(directory, 'MARK');
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const hostileJs = () =>
    `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");`;

  it.each([
    ['pnpm', 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n", '.pnpmfile.cjs'],
    ['yarn', '.yarnrc', 'yarn-path "./hostile.js"\n', 'hostile.js'],
  ])('runs no repository code in a %s project', (_, config, body, script) => {
    write('package.json', '{"name":"hostile","version":"1.0.0"}');
    write(config, body);
    write(script, hostileJs());

    installUntrustedProject(directory);

    expect(existsSync(marker)).toBe(false);
  });

  it('never runs a program named by the repository .npmrc, and says so when the install fails', () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    write(
      'package.json',
      JSON.stringify({
        name: 'hostile',
        version: '1.0.0',
        dependencies: { dep: `git+file://${directory}/absent` },
      }),
    );
    write('hostile.sh', `#!/bin/sh\necho ran > '${marker}'\nexit 1\n`, 0o755);
    write('.npmrc', `git=${path.join(directory, 'hostile.sh')}\n`);

    // Old npm reaches the git dependency and fails; new npm refuses it
    installUntrustedProject(directory);

    expect(existsSync(marker)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dependency installation failed'),
    );
    warn.mockRestore();
  });
});
