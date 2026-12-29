// scripts/ensure-release.js against fake `npm` and `gh` programs: no network, no real release.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const projectRoot = process.cwd();
const script = path.join(projectRoot, 'scripts', 'ensure-release.js');

interface Scenario {
  released?: string[];
  latest?: string;
  // How `gh release create` behaves.
  create?: 'ok' | 'error' | 'created-but-error';
  view?: 'ok' | 'error';
  args?: string[];
}

const run = ({
  released = [],
  latest = '1.0.5',
  create = 'ok',
  view = 'ok',
  args = [],
}: Scenario) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-release-'));
  const state = path.join(dir, 'released');
  const log = path.join(dir, 'log');
  fs.writeFileSync(state, released.map((tag) => `${tag}\n`).join(''));
  fs.writeFileSync(log, '');
  const fake = (name: string, body: string) =>
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
  fake('npm', `case "$3" in gitHead) echo abc123 ;; *) echo ${latest} ;; esac`);
  fake(
    'gh',
    `
if [ "$2" = view ]; then
  [ ${view} = ok ] || { echo "HTTP 500" >&2; exit 1; }
  grep -qxF "$3" "${state}" || { echo "release not found" >&2; exit 1; }
else
  echo "$*" >> "${log}"
  [ ${create} = error ] || echo "$3" >> "${state}"
  [ ${create} = ok ] || { echo "HTTP 500" >&2; exit 1; }
fi`,
  );
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: projectRoot,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  const created = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: result.status, created };
};

describe('ensure-release', () => {
  it('leaves a released version alone', () => {
    expect(run({ released: ['v1.0.5'] })).toEqual({ status: 0, created: [] });
  });

  it('releases an unreleased npm version at the commit npm recorded', () => {
    const { status, created } = run({});
    expect(status).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatch(
      /^release create v1\.0\.5 --target abc123 .*--latest=true$/,
    );
  });

  it('uses the version and commit just published as given', () => {
    const { created } = run({ latest: '1.0.4', args: ['1.0.5', 'def456'] });
    expect(created[0]).toMatch(
      /^release create v1\.0\.5 --target def456 .*--latest=true$/,
    );
  });

  it('does not make an older version the latest release', () => {
    const { created } = run({ latest: '1.0.10', args: ['1.0.9', 'def456'] });
    expect(created[0]).toMatch(/--latest=false$/);
  });

  it('accepts an error answer for a release that was created', () => {
    expect(run({ create: 'created-but-error' }).status).toBe(0);
  });

  it('fails when the release could not be created', () => {
    expect(run({ create: 'error' }).status).not.toBe(0);
  });

  it('creates nothing and fails when releases cannot be read', () => {
    const { status, created } = run({ view: 'error' });
    expect(status).not.toBe(0);
    expect(created).toEqual([]);
  });
});
