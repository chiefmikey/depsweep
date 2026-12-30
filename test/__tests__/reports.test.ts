import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scripts = path.resolve(__dirname, '../../scripts');
const directory = mkdtempSync(path.join(os.tmpdir(), 'depsweep-reports-'));
const reportFile = path.join(directory, 'report.json');

afterAll(() => {
  unlinkSync(reportFile);
  rmdirSync(directory);
});

function run(
  script: 'generate-report.js' | 'generate-pr-body.js',
  data: unknown,
  { stdin = false, deps = '' } = {},
): string {
  const json = JSON.stringify(data);
  const args = [path.join(scripts, script)];
  if (!stdin) {
    writeFileSync(reportFile, json);
    args.push(reportFile);
  }
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: { ...process.env, INPUT_DEPS: deps },
    input: stdin ? json : undefined,
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).not.toMatch(/\[object Object\]|undefined|NaN/);
  return result.stdout;
}

const report = (data: unknown, options?: { stdin?: boolean }) =>
  run('generate-report.js', data, options);
const prBody = (data: unknown, options?: { deps?: string; stdin?: boolean }) =>
  run('generate-pr-body.js', data, options);

const impact = (factor = 1) => ({
  monthlyDownloads: 12_000,
  energyWasteKwh: 2 * factor,
  carbonWasteKg: 1 * factor,
  waterWasteLiters: 3.5 * factor,
  carMilesEquivalent: 2.5 * factor,
});

const dependency = (name: string, value: unknown = impact()) => ({
  name,
  category: 'dependency',
  unpackedSize: 2048,
  impact: value,
});

const devDependency = (name: string) => ({
  name,
  category: 'devDependency',
  unpackedSize: 0,
  impact: null,
});

const pkg = (project: string, unusedDependencies: unknown[], extra = {}) => ({
  project,
  totalDependencies: 10,
  unusedDependencies,
  protectedDependencies: [],
  ...extra,
});

const root = (unused: unknown[], extra = {}) =>
  pkg('demo', unused, {
    packageManager: 'npm',
    timestamp: '2026-01-02T03:04:05.000Z',
    version: '2.0.0',
    ...extra,
  });

const member = (name: string, unused: unknown[]) =>
  pkg(name, unused, { path: `packages/${name}` });

describe('generate-report', () => {
  it.each([false, true])('lists string entries (stdin: %s)', (stdin) => {
    const output = report(
      root(['left-pad', '@scope/thing'], {
        protectedDependencies: ['typescript'],
      }),
      { stdin },
    );
    expect(output).toContain('| `left-pad` |');
    expect(output).toContain('| `@scope/thing` |');
    expect(output).toContain('**Total Dependencies:** 10');
    expect(output).toContain('`typescript`');
    expect(output).not.toMatch(/Impact per month|Unpacked size|Type \|/);
  });

  it('shows object entries with type, size and summed impact', () => {
    const output = report(
      root([dependency('a'), dependency('b'), devDependency('c')]),
    );
    expect(output).toContain('| `a` | dependency | 2.0 KB |');
    expect(output).toContain('| `c` | devDependency |  |');
    expect(output).toContain('| Installs | 12,000 |');
    expect(output).toContain('| Energy | 4 kWh |');
    expect(output).toContain('| Carbon | 2 kg CO2e |');
    expect(output).toContain('| Water | 7 L |');
    expect(output).toContain('| Equivalent car travel | 5 miles |');
    expect(output).toContain('devDependencies are not installed by consumers');
    expect(output).not.toContain('0 B');
  });

  it('leaves out impact when every impact is null or empty', () => {
    const output = report(
      root([devDependency('a'), dependency('b', null), dependency('c', {})]),
    );
    expect(output).not.toMatch(/Impact per month|Per month/);
  });

  it('groups workspaces, root first, and only counts clean packages', () => {
    const output = report(
      root([dependency('a')], {
        workspaces: [
          member('zeta', [dependency('z')]),
          member('clean', []),
          member('alpha', ['y']),
        ],
      }),
    );
    expect(output).toContain('**Packages Scanned:** 4');
    expect(output).toContain('**Total Dependencies (all packages):** 40');
    expect(output).toContain('3, in 3 packages');
    expect(output).toContain('### `demo` (root) — 1 unused');
    expect(output).toContain('### `zeta` in `packages/zeta` — 1 unused');
    expect(output.indexOf('(root)')).toBeLessThan(output.indexOf('`zeta`'));
    expect(output.indexOf('`zeta`')).toBeLessThan(output.indexOf('`alpha`'));
    expect(output).not.toContain('packages/clean');
    // installs are per package and are not added across packages
    expect(output).not.toContain('| Installs |');
    expect(output).toContain('installs 12,000');
    expect(output).toContain('| Energy | 4 kWh |');
  });

  it('reports unused workspace entries when the root is clean', () => {
    const output = report(
      root([], { workspaces: [member('core', ['only-here'])] }),
    );
    expect(output).toContain('| `only-here` |');
    expect(output).not.toContain('(root)');
    expect(output).not.toContain('No unused dependencies');
  });

  it('says a single clean package is clean', () => {
    const output = report(root([]));
    expect(output).toContain('## No unused dependencies found');
    expect(output).toContain('among 10 dependencies.');
  });

  it('says how to remove findings, and only when there are some', () => {
    const found = report({ project: 'app', unusedDependencies: ['left-pad'] });
    const clean = report({ project: 'app', unusedDependencies: [] });
    expect(found).toContain('Run `npx depsweep` in a checkout');
    expect(clean).not.toContain('npx depsweep');
  });

  it('says a clean multi-package project is clean', () => {
    const output = report(
      root([], { workspaces: [member('a', []), member('b', [])] }),
    );
    expect(output).toContain('among 30 dependencies in 3 packages.');
  });

  it('keeps hostile names and paths inside one code span each', () => {
    const hostile =
      'x`| @octocat <img src=x>\n## injected\r\u2028| ](http://evil) #1';
    const output = report(
      root([hostile], {
        project: hostile,
        packageManager: hostile,
        version: hostile,
        protectedDependencies: [hostile],
        workspaces: [
          { ...member('evil', [dependency(hostile)]), path: hostile },
        ],
      }),
    );
    expect(output).not.toMatch(/^## injected/m);
    expect(output).not.toContain('<img');
    // nothing hostile survives outside code spans
    const outside = output.replace(/`[^`\n]*`/g, '');
    expect(outside).not.toMatch(/@octocat|injected|evil\)|#1/);
    for (const line of output.split('\n')) {
      expect((line.match(/`/g) ?? []).length % 2).toBe(0);
      if (line.startsWith('| `x')) {
        expect(line.match(/\|/g)!.length).toBeLessThanOrEqual(4);
      }
    }
  });

  it('cuts whole package sections to fit the comment limit', () => {
    const members = Array.from({ length: 400 }, (_, index) =>
      member(
        `p${index}`,
        Array.from({ length: 10 }, (__, dep) => dependency(`dep-${dep}`)),
      ),
    );
    const output = report(root([dependency('a')], { workspaces: members }));
    expect(output.length).toBeLessThan(60_000);
    const shown = output.match(/^### `p\d+`.*$/gm)!.length;
    expect(output).toContain(`**${400 - shown} more packages`);
    expect(output.match(/^\| `dep-9` \|/gm)).toHaveLength(shown);
    expect(output).toContain('## Impact per month');
    expect(output).toContain('Generated by [DepSweep]');
  });

  it('cuts rows when one package alone is over the limit', () => {
    const many = Array.from({ length: 5000 }, (_, index) => `dep-${index}`);
    for (const data of [
      root(many),
      root(many, { workspaces: [member('a', ['b'])] }),
    ]) {
      const output = report(data);
      expect(output.length).toBeLessThan(60_000);
      expect(output).toMatch(/\d+ more not shown\./);
    }
  });
});

describe('generate-pr-body', () => {
  it('covers the root package only', () => {
    const output = prBody(
      root([dependency('a'), devDependency('b')], {
        workspaces: [member('core', [dependency('elsewhere', impact(100))])],
      }),
    );
    expect(output).toContain('removes **2 unused dependencies**');
    expect(output).toContain('| `a` | dependency | 2.0 KB |');
    expect(output).toContain('| Energy | 2 kWh |');
    expect(output).not.toContain('elsewhere');
    expect(output).toContain('1 workspace package. This PR does not change it');
  });

  it('accepts string entries on stdin', () => {
    const output = prBody(root(['left-pad']), { stdin: true });
    expect(output).toContain('| `left-pad` |');
    expect(output).not.toContain('### Environmental Impact');
  });

  it('describes exactly the dependencies the workflow removes', () => {
    const output = prBody(root([dependency('a'), dependency('b')]), {
      deps: 'a, other',
    });
    expect(output).toContain('removes **2 dependencies**');
    expect(output).toContain('| `a` |');
    expect(output).not.toContain('| `b` |');
    expect(output).toContain('requested for `other`, which this scan did not');
    expect(output).toContain('| Energy | 2 kWh |');
  });

  it('neutralises hostile names and stays under the limit', () => {
    const many = Array.from({ length: 5000 }, (_, index) => `d\`|\n${index}`);
    const output = prBody(root(many));
    expect(output.length).toBeLessThan(60_000);
    expect(output).toContain("| `d'¦ 0` |");
  });
});
