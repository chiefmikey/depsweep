/**
 * Remote scans: the real CLI with stand-in git and npm, no network.
 */

import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const cliPath = resolve(process.cwd(), 'dist/index.js');
let base = '';

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'depsweep-remote-'));
});

afterEach(() => {
  rmSync(base, { force: true, recursive: true });
});

function writeCommand(name: string, script: string): void {
  const file = join(base, 'bin', name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

// Scans owner/repo, whose package.json has the given text.
async function scanRemote(
  packageJson: string,
  { interrupt = false } = {},
): Promise<{ left: string[]; output: string }> {
  const temporary = join(base, 'tmp');
  mkdirSync(join(base, 'bin'));
  mkdirSync(temporary);
  writeFileSync(join(base, 'manifest.json'), packageJson);
  writeCommand(
    'git',
    `[ "$1" = clone ] || exit 0
for directory; do :; done
mkdir "$directory" && cp "${base}/manifest.json" "$directory/package.json"`,
  );
  writeCommand(
    'npm',
    `[ "$1" = --version ] && echo 99.0.0 && exit
mkdir -p node_modules/x${interrupt ? '; sleep 1' : ''}`,
  );

  const child = spawn(
    process.execPath,
    [cliPath, 'owner/repo', '--no-progress'],
    {
      cwd: base,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PATH: `${join(base, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        TMPDIR: temporary,
      },
    },
  );
  let output = '';
  const collect = (chunk: Buffer): void => {
    output += chunk.toString();
    if (interrupt && output.includes('Installing')) {
      child.kill('SIGTERM');
    }
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  await new Promise((done) => {
    child.on('close', done);
  });
  return { left: readdirSync(temporary), output };
}

describe('the clone of a remote scan is removed', () => {
  const manifest = '{"name":"repo","dependencies":{"left-pad":"1.0.0"}}';

  it('after a scan', async () => {
    const { left, output } = await scanRemote(manifest);

    expect(output).toContain('- left-pad');
    expect(left).toEqual([]);
  });

  it('after an error', async () => {
    const { left, output } = await scanRemote('{ not json');

    expect(output).toContain('Fatal error');
    expect(left).toEqual([]);
  });

  it('after an interrupt', async () => {
    const { left, output } = await scanRemote(manifest, { interrupt: true });

    expect(output).not.toContain('- left-pad');
    expect(left).toEqual([]);
  });
});
