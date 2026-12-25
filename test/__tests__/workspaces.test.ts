/**
 * Multi-package projects: real temp directories, no mocks, no network.
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  buildRemovalCommand,
  getSearchText,
  isYarnBerry,
} from '../../src/helpers.js';
import { planScan, scanPackages } from '../../src/scan.js';
import {
  findWorkspace,
  readWorkspace,
  staysInside,
} from '../../src/workspaces.js';

const cliPath = resolve(process.cwd(), 'dist/index.js');
const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

type Files = Record<string, string | Record<string, unknown>>;

function makeTree(files: Files): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'depsweep-ws-')));
  temporary.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(
      join(root, name),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  return root;
}

function manifest(
  name: string,
  dependencies: string[] = [],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    dependencies: Object.fromEntries(
      dependencies.map((dependency) => [dependency, '1.0.0']),
    ),
    name,
    private: true,
    ...extra,
  };
}

function monorepo(
  rootDependencies: string[],
  files: Files,
  rootExtra: Record<string, unknown> = {},
): string {
  return makeTree({
    'package.json': manifest('root', rootDependencies, {
      workspaces: ['packages/*'],
      ...rootExtra,
    }),
    ...files,
  });
}

// Unused and removable dependencies by package name
async function scan(
  directory: string,
  options: { ignore?: string[]; safe?: string[] } = {},
): Promise<Record<string, string[]>> {
  const plan = await planScan({
    directory,
    ignore: options.ignore ?? [],
    workspace: await findWorkspace(directory),
  });
  const scans = await scanPackages(plan, {
    aggressive: false,
    safe: options.safe ?? [],
  });
  return Object.fromEntries(
    scans.map((each) => [each.name, each.unusedDependencies]),
  );
}

function runCli(directory: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [cliPath, '--no-progress', '--dry-run', ...args],
    { cwd: directory, encoding: 'utf8', input: '' },
  );
}

async function memberPaths(root: string): Promise<string[]> {
  const workspace = await readWorkspace(root);
  return (workspace?.packages ?? []).map((member) =>
    member.slice(root.length + 1),
  );
}

describe('member discovery', () => {
  const members: Files = {
    'packages/a/package.json': manifest('a'),
    'packages/b/package.json': manifest('b'),
  };

  it.each([
    [
      'a package.json array',
      { 'package.json': { workspaces: ['packages/*'] } },
    ],
    [
      'a package.json packages object',
      { 'package.json': { workspaces: { packages: ['packages/*'] } } },
    ],
    [
      'pnpm-workspace.yaml',
      {
        'package.json': {},
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      },
    ],
    [
      'lerna.json',
      { 'lerna.json': { packages: ['packages/*'] }, 'package.json': {} },
    ],
  ])('reads %s', async (_label, files: Files) => {
    const root = makeTree({ ...members, ...files });

    expect(await memberPaths(root)).toEqual(['packages/a', 'packages/b']);
  });

  it('honors a negated pattern', async () => {
    const root = makeTree({
      ...members,
      'package.json': { workspaces: ['packages/*', '!packages/b'] },
    });

    expect(await memberPaths(root)).toEqual(['packages/a']);
  });

  it('keeps "../*" and manifests linked from outside out', async () => {
    const base = makeTree({
      'outside/package.json': manifest('outside'),
      'repo/package.json': { workspaces: ['../*', 'packages/*'] },
      'repo/packages/a/package.json': manifest('a'),
    });
    const root = join(base, 'repo');
    mkdirSync(join(root, 'packages/linked'));
    symlinkSync(
      join(base, 'outside/package.json'),
      join(root, 'packages/linked/package.json'),
    );
    mkdirSync(join(root, 'packages/broken'));
    symlinkSync(
      join(base, 'missing/package.json'),
      join(root, 'packages/broken/package.json'),
    );

    expect(await memberPaths(root)).toEqual(['packages/a']);
  });

  it('does not search outside the root', async () => {
    for (const pattern of [
      '../**',
      'packages/../../*',
      '{..,x}/*',
      String.raw`.\./*`,
      String.raw`\.\./*`,
      '/tmp/*',
      'C:/tmp/*',
      '!../*',
    ]) {
      expect([pattern, staysInside(pattern)]).toEqual([pattern, false]);
    }
    for (const pattern of ['*', './packages/*', '!packages/.old', '.']) {
      expect([pattern, staysInside(pattern)]).toEqual([pattern, true]);
    }

    const root = makeTree({ 'package.json': { workspaces: ['../*'] } });
    expect(await readWorkspace(root)).toEqual({ packages: [], root });
  });

  it('finds the root from a member and not from a non-member', async () => {
    const root = monorepo([], {
      'packages/a/package.json': manifest('a'),
      'tools/x/package.json': manifest('x'),
    });

    expect((await findWorkspace(join(root, 'packages/a')))?.root).toBe(root);
    expect(await findWorkspace(join(root, 'tools/x'))).toBeUndefined();
  });
});

describe('which packages are scanned', () => {
  const files: Files = {
    'packages/a/package.json': manifest('a', ['alpha-lib']),
    'packages/b/package.json': manifest('b', ['beta-lib']),
    'tools/x/package.json': manifest('x', ['gamma-lib']),
  };

  it('scans the root and every member at the root', async () => {
    const root = monorepo(['root-lib'], files);

    expect(await scan(root)).toEqual({
      a: ['alpha-lib'],
      b: ['beta-lib'],
      root: ['root-lib'],
    });
  });

  it('scans only the member it runs in', async () => {
    const root = monorepo(['root-lib'], files);

    expect(await scan(join(root, 'packages/a'))).toEqual({ a: ['alpha-lib'] });
  });

  it('treats a directory that is not a member as a single package', async () => {
    const root = monorepo(['root-lib'], {
      ...files,
      'eslint.config.js': "export default ['gamma-lib'];",
    });

    expect(await scan(join(root, 'tools/x'))).toEqual({ x: ['gamma-lib'] });
  });

  it('reports on the member, not the root, when run from inside it', () => {
    const root = monorepo(['root-lib'], files);

    const result = runCli(join(root, 'packages/a', '.'), '--json');
    const report = JSON.parse(result.stdout) as Record<string, unknown>;

    expect(report.project).toBe('a');
    expect(report.unusedDependencies).toEqual(['alpha-lib']);
    expect(report).not.toHaveProperty('workspaces');
  });
});

describe("a member's dependencies", () => {
  async function unusedInA(
    memberFiles: Files,
    rootFiles: Files = {},
    rootExtra: Record<string, unknown> = {},
    memberExtra: Record<string, unknown> = {},
  ): Promise<string[] | undefined> {
    const root = monorepo(
      [],
      {
        'packages/a/package.json': manifest('a', ['alpha-lib'], memberExtra),
        ...memberFiles,
        ...rootFiles,
      },
      rootExtra,
    );
    const whole = await scan(root);
    const alone = await scan(join(root, 'packages/a'));
    expect(alone.a).toEqual(whole.a);
    return whole.a;
  }

  it('counts its own files', async () => {
    expect(
      await unusedInA({ 'packages/a/src/i.js': "import 'alpha-lib';" }),
    ).toEqual([]);
  });

  it('counts a config file in the workspace root', async () => {
    expect(
      await unusedInA(
        {},
        { 'eslint.config.js': "export default { plugins: ['alpha-lib'] };" },
      ),
    ).toEqual([]);
  });

  it('counts a root script', async () => {
    expect(
      await unusedInA({}, {}, { scripts: { build: 'alpha-lib build' } }),
    ).toEqual([]);
  });

  it('does not count the pnpm catalog', async () => {
    expect(
      await unusedInA(
        {},
        {
          'pnpm-workspace.yaml':
            "packages:\n  - 'packages/*'\ncatalog:\n  alpha-lib: 1.0.0\n",
        },
      ),
    ).toEqual(['alpha-lib']);
  });

  it('does not count a sibling', async () => {
    expect(
      await unusedInA({
        'packages/b/i.js': "import 'alpha-lib';",
        'packages/b/package.json': manifest('b', ['alpha-lib']),
      }),
    ).toEqual(['alpha-lib']);
  });

  it('does not count a member nested inside it', async () => {
    const root = makeTree({
      'package.json': { workspaces: ['packages/*', 'packages/a/plugin'] },
      'packages/a/package.json': manifest('a', ['alpha-lib']),
      'packages/a/plugin/i.js': "import 'alpha-lib';",
      'packages/a/plugin/package.json': manifest('plugin', ['alpha-lib']),
    });

    expect(await scan(root)).toMatchObject({ a: ['alpha-lib'], plugin: [] });
  });

  it('is judged separately from the same dependency of the root', async () => {
    const root = monorepo(['alpha-lib'], {
      'packages/a/package.json': manifest('a', ['alpha-lib']),
      'scripts/release.js': "import 'alpha-lib';",
    });

    expect(await scan(root)).toEqual({ a: ['alpha-lib'], root: [] });
  });

  it('finds the binary name in a hoisted manifest', async () => {
    const root = monorepo([], {
      'node_modules/hoisted-tool/package.json': { bin: { zzq: 'cli.js' } },
      'packages/a/package.json': manifest('a', ['hoisted-tool'], {
        scripts: { build: 'zzq build' },
      }),
    });

    expect(await scan(root)).toMatchObject({ a: [] });
  });

  it('finds a peer requirement in a hoisted manifest', async () => {
    const root = monorepo([], {
      'node_modules/peer-host/package.json': {
        peerDependencies: { 'peer-lib': '*' },
      },
      'packages/a/i.js': "import 'peer-host';",
      'packages/a/package.json': manifest('a', ['peer-host', 'peer-lib']),
    });

    expect(await scan(root)).toMatchObject({ a: [] });
  });

  it('reads a sibling from the workspace when nothing is installed', async () => {
    const root = monorepo(['kit', 'kit-peer'], {
      'i.js': "import 'kit';",
      'packages/a/i.js': "import 'kit';",
      'packages/a/package.json': manifest('a', ['kit', 'kit-peer', 'other'], {
        scripts: { build: 'zzq build' },
      }),
      'packages/b/package.json': manifest('b', ['kit'], {
        scripts: { build: 'zzq build' },
      }),
      'packages/kit/package.json': manifest('kit', [], {
        bin: { zzq: 'cli.js' },
        peerDependencies: { 'kit-peer': '*' },
      }),
    });

    expect(await scan(root)).toEqual({
      a: ['other'],
      b: [],
      kit: [],
      root: [],
    });
    expect(await scan(join(root, 'packages/a'))).toEqual({ a: ['other'] });
  });

  it('keeps the peer of a root dependency that only a member installs', async () => {
    const root = monorepo(['peer-host', 'peer-lib'], {
      'i.js': "import 'peer-host';",
      'packages/a/i.js': "import 'peer-host';",
      'packages/a/node_modules/peer-host/package.json': {
        peerDependencies: { 'peer-lib': '*' },
      },
      'packages/a/package.json': manifest('a', ['peer-host']),
    });

    expect(await scan(root)).toEqual({ a: [], root: [] });
  });
});

describe("the root package's dependencies", () => {
  it('counts use anywhere in the tree, also under an ignored folder', async () => {
    const root = monorepo(['alpha-lib'], {
      '.gitignore': 'build\n',
      'packages/build/i.js': "import 'alpha-lib';",
      'packages/build/package.json': manifest('build'),
    });

    expect(await scan(root)).toMatchObject({ root: [] });
  });

  it('does not count a listing in a member manifest', async () => {
    const root = monorepo(['alpha-lib', 'beta-lib'], {
      'packages/a/package.json': manifest('beta-lib', [], {
        devDependencies: { 'alpha-lib': '1.0.0' },
        overrides: { 'alpha-lib': '1.0.0' },
        peerDependenciesMeta: { 'alpha-lib': { optional: true } },
      }),
    });

    expect(await scan(root)).toMatchObject({
      root: ['alpha-lib', 'beta-lib'],
    });
  });

  it('counts a member script', async () => {
    const root = monorepo(['alpha-lib'], {
      'packages/a/package.json': manifest('a', [], {
        scripts: { build: 'alpha-lib build' },
      }),
    });

    expect(await scan(root)).toMatchObject({ root: [] });
  });
});

describe('a nested package.json', () => {
  const content = JSON.stringify({
    dependencies: { 'alpha-lib': '1' },
    jest: { preset: 'beta-lib' },
    name: 'gamma-lib',
  });

  it.each([false, true])(
    'is searched without its declarations (loose mode: %s)',
    (loose) => {
      const text = getSearchText(
        '/p/packages/a/package.json',
        content,
        loose,
        new Map(),
      );

      expect(text).toContain('beta-lib');
      expect(text).not.toContain('alpha-lib');
      expect(text).not.toContain('gamma-lib');
    },
  );

  it('keeps its full text when it does not parse', () => {
    expect(
      getSearchText('/p/a/package.json', '{ "alpha-lib"', false, new Map()),
    ).toBe('{ "alpha-lib"');
  });
});

describe('--ignore and --safe', () => {
  const files: Files = {
    'examples/demo/package.json': manifest('demo', ['demo-lib']),
    'packages/a/package.json': manifest('a', ['alpha-lib']),
  };
  const extra = { workspaces: ['packages/*', 'examples/*'] };

  it.each(['examples', 'examples/', 'examples/**', 'examples/*'])(
    'skips the members covered by %s',
    async (pattern) => {
      const root = monorepo([], files, extra);

      expect(await scan(root, { ignore: [pattern] })).toEqual({
        a: ['alpha-lib'],
        root: [],
      });
    },
  );

  it('holds safe dependencies back in every package', async () => {
    const root = monorepo(['alpha-lib'], files, extra);

    expect(await scan(root, { safe: ['alpha-lib'] })).toEqual({
      a: [],
      demo: ['demo-lib'],
      root: [],
    });
  });
});

describe('CLI output', () => {
  const rootKeys = [
    'packageManager',
    'project',
    'protectedDependencies',
    'timestamp',
    'totalDependencies',
    'unusedDependencies',
    'version',
  ];

  it('adds one entry per member, in path order, to JSON', () => {
    const root = monorepo([], {
      'packages/b/i.js': "import 'beta-lib';",
      'packages/b/package.json': manifest('b', ['beta-lib']),
      'packages/a/package.json': manifest('a', ['alpha-lib']),
    });

    const report = JSON.parse(runCli(root, '--json').stdout) as Record<
      string,
      unknown
    >;

    expect(Object.keys(report)).toEqual([...rootKeys, 'workspaces']);
    expect(report).toMatchObject({
      project: 'root',
      totalDependencies: 0,
      unusedDependencies: [],
    });
    expect(report.workspaces).toEqual([
      {
        project: 'a',
        path: 'packages/a',
        totalDependencies: 1,
        unusedDependencies: ['alpha-lib'],
        protectedDependencies: [],
      },
      {
        project: 'b',
        path: 'packages/b',
        totalDependencies: 1,
        unusedDependencies: [],
        protectedDependencies: [],
      },
    ]);
  });

  it('keeps the single-package JSON shape without a workspace', () => {
    const root = makeTree({ 'package.json': manifest('solo', ['alpha-lib']) });

    const report = JSON.parse(runCli(root, '--json').stdout) as object;

    expect(Object.keys(report)).toEqual(rootKeys);
  });

  it('fails --fail-on-unused for a finding in a member only', () => {
    const root = monorepo([], {
      'packages/a/package.json': manifest('a', ['alpha-lib']),
    });

    expect(runCli(root, '--fail-on-unused').status).toBe(1);
    expect(runCli(root).status).toBe(0);
  });

  it('lists each package under a heading and sums up', () => {
    const root = monorepo(['root-lib'], {
      'packages/a/package.json': manifest('a', ['alpha-lib']),
      'packages/b/package.json': manifest('b'),
    });

    const { stdout } = runCli(root);

    expect(stdout).toContain('root (.)\n- root-lib');
    expect(stdout).toContain('a (packages/a)\n- alpha-lib');
    expect(stdout).not.toContain('b (packages/b)');
    expect(stdout).toContain(
      'Scanned 3 packages: 2 unused dependencies in 2 packages',
    );
  });

  it('says which member it is scanning', () => {
    const root = monorepo([], {
      'packages/a/package.json': manifest('a', ['alpha-lib']),
    });

    expect(runCli(join(root, 'packages/a')).stdout).toContain(
      `Scanning workspace package a (packages/a) of ${root}`,
    );
  });

  it('warns once about missing node_modules', () => {
    const root = monorepo([], {
      'packages/a/package.json': manifest('a', ['alpha-lib']),
      'packages/b/package.json': manifest('b', ['beta-lib']),
    });

    const { stderr } = runCli(root);

    expect(stderr.match(/node_modules not found/gu)).toHaveLength(1);
  });

  it('keeps progress within bounds when there is nothing to scan', () => {
    const root = monorepo([], {});

    const result = spawnSync(process.execPath, [cliPath, '--dry-run'], {
      cwd: root,
      encoding: 'utf8',
      input: '',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('NaN');
  });
});

describe('removal', () => {
  const dependencies = ['left', '@scope/right'];

  it.each([
    ['npm', {}, ['npm', 'uninstall']],
    ['bun', { atWorkspaceRoot: true }, ['bun', 'remove']],
    ['pnpm', { atWorkspaceRoot: true }, ['pnpm', 'remove']],
    ['yarn', {}, ['yarn', 'remove']],
    ['yarn', { atWorkspaceRoot: true }, ['yarn', 'remove', '-W']],
    ['yarn', { atWorkspaceRoot: true, yarnBerry: true }, ['yarn', 'remove']],
  ])('builds the %s command', (packageManager, where, start) => {
    expect(
      buildRemovalCommand({ dependencies, packageManager, ...where }),
    ).toEqual([...start, ...dependencies]);
  });

  it('leaves invalid names out', () => {
    expect(
      buildRemovalCommand({
        dependencies: ['--registry=x', '../up', 'a b', 'ok'],
        packageManager: 'npm',
      }),
    ).toEqual(['npm', 'uninstall', 'ok']);
    expect(
      buildRemovalCommand({ dependencies: ['-g'], packageManager: 'npm' }),
    ).toBeUndefined();
  });

  it('tells yarn 2+ from yarn classic', () => {
    const classic = makeTree({ 'package.json': {} });
    const berry = makeTree({ '.yarnrc.yml': '', 'package.json': {} });

    expect(isYarnBerry(classic, {})).toBe(false);
    expect(isYarnBerry(classic, { packageManager: 'yarn@1.22.22' })).toBe(
      false,
    );
    expect(isYarnBerry(classic, { packageManager: 'yarn@4.5.0' })).toBe(true);
    expect(isYarnBerry(classic, { packageManager: 'yarn@10.0.0' })).toBe(true);
    expect(isYarnBerry(berry, {})).toBe(true);
  });
});
