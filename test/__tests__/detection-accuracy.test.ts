/**
 * Detection accuracy: real temp-directory projects, no mocks, no network.
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { isProtectedDependency } from '../../src/constants.js';
import {
  getDependencies,
  getDependencyInfo,
  getPackageContext,
  getSourceFiles,
} from '../../src/utils.js';

const cliPath = resolve(process.cwd(), 'dist/index.js');
const projects: string[] = [];

interface Manifest {
  [key: string]: unknown;
  devDependencies?: Record<string, string>;
}

function makeProject(
  dependencies: string[],
  files: Record<string, string> = {},
  manifest: Manifest = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'depsweep-accuracy-'));
  projects.push(root);
  const packageJson = {
    name: 'fixture',
    private: true,
    devDependencies: Object.fromEntries(
      dependencies.map((dependency) => [dependency, '1.0.0']),
    ),
    ...manifest,
  };
  const all = { 'package.json': JSON.stringify(packageJson), ...files };
  for (const [name, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

async function findUnused(
  dependencies: string[],
  files: Record<string, string> = {},
  manifest: Manifest = {},
): Promise<string[]> {
  const root = makeProject(dependencies, files, manifest);
  const packageJsonPath = join(root, 'package.json');
  const context = await getPackageContext(packageJsonPath);
  const sourceFiles = await getSourceFiles(root);
  const names = await getDependencies(packageJsonPath);
  const unused: string[] = [];
  for (const name of names) {
    const info = await getDependencyInfo(
      name,
      context,
      sourceFiles,
      new Set(names),
    );
    if (info.usedInFiles.length === 0 && info.requiredByPackages.size === 0) {
      unused.push(name);
    }
  }
  return unused.sort();
}

function runCli(root: string, ...args: string[]) {
  const result = spawnSync(
    process.execPath,
    [cliPath, '--no-progress', ...args],
    { cwd: root, encoding: 'utf8', input: '' },
  );
  return {
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

function cliUnused(root: string, ...args: string[]): string[] {
  const { stdout } = runCli(root, '--json', ...args);
  return (JSON.parse(stdout) as { unusedDependencies: string[] })
    .unusedDependencies;
}

afterAll(() => {
  for (const root of projects) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('--ignore', () => {
  const root = () =>
    makeProject(['left-pad', 'right-pad'], {
      'skipme/a.js': "require('left-pad');\n",
      'b/c.js': "require('right-pad');\n",
    });

  it.each(['skipme', 'skipme/', 'skipme/**'])('excludes %s', (pattern) => {
    expect(cliUnused(root(), '--ignore', pattern)).toEqual(['left-pad']);
  });

  it('excludes each entry of a comma-separated list', () => {
    expect(cliUnused(root(), '--ignore', 'skipme, b/**')).toEqual([
      'left-pad',
      'right-pad',
    ]);
  });

  it('does not read ignored config files into the context', async () => {
    const project = makeProject([], { 'skipme/x.config.json': '{}' });
    const context = await getPackageContext(join(project, 'package.json'), [
      'skipme',
    ]);
    expect(Object.keys(context.configs ?? {})).toEqual(['package.json']);
  });
});

describe('comments, identifiers and prose are not usage', () => {
  it('ignores names in comments and identifiers', async () => {
    await expect(
      findUnused(['moment', 'uuid'], {
        'src/a.ts':
          '// from the moment iteration starts\nconst uuid = 1;\nexport default uuid;\n',
      }),
    ).resolves.toEqual(['moment', 'uuid']);
  });

  it('ignores names in prose files', async () => {
    await expect(
      findUnused(['moment'], {
        'README.md': 'We moved away from moment last year.\n',
        CHANGELOG: '- dropped moment\n',
      }),
    ).resolves.toEqual(['moment']);
  });

  it('counts import forms and node_modules paths in prose files', async () => {
    await expect(
      findUnused(['moment', 'uuid'], {
        'docs/a.md': "import m from 'moment/locale/de'\n",
        'docs/b.txt': 'see node_modules/uuid/index.js\n',
      }),
    ).resolves.toEqual([]);
  });
});

describe('bundles are not usage', () => {
  it('skips package-manager releases, minified files and nested lockfiles', async () => {
    await expect(
      findUnused(['moment'], {
        '.yarn/releases/yarn-4.0.0.cjs': "require('moment');\n",
        '.pnp.cjs': "require('moment');\n",
        'public/app.min.js': "require('moment');\n",
        'public/app.js.map': '{"sources":["moment"]}',
        'sub/package-lock.json': '{"name":"moment"}',
      }),
    ).resolves.toEqual(['moment']);
  });
});

describe('tools configured without being named', () => {
  it('treats coverage-v8 as used when coverage is on with no provider', async () => {
    await expect(
      findUnused(['vitest', '@vitest/coverage-v8'], {
        'config/vitest.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { coverage: { enabled: true } } });\n",
      }),
    ).resolves.not.toContain('@vitest/coverage-v8');
  });

  it('does not assume coverage-v8 when another provider is configured', async () => {
    await expect(
      findUnused(['vitest', '@vitest/coverage-v8'], {
        'vitest.config.ts':
          "export default { test: { coverage: { provider: 'istanbul' } } };\n",
      }),
    ).resolves.toContain('@vitest/coverage-v8');
  });

  it('treats coverage-v8 as used when only the CI workflow asks for coverage', async () => {
    await expect(
      findUnused(['vitest', '@vitest/coverage-v8'], {
        '.github/workflows/ci.yml': 'steps:\n  - run: npm test -- --coverage\n',
        'vitest.config.ts': 'export default { test: {} };\n',
      }),
    ).resolves.not.toContain('@vitest/coverage-v8');
  });

  it.each([
    ['icons.ts', "import Logo from '~icons/logos/vue';\n"],
    ['icons.ts', "import Logo from 'virtual:icons/logos/vue';\n"],
    ['page.html', '<i class="mr-2 i-logos-vue"></i>\n'],
    ['Page.vue', '<template><Icon icon="logos:vue" /></template>\n'],
  ])('finds an icon set by the icons named in %s', async (file, content) => {
    await expect(
      findUnused(['@iconify-json/logos', '@iconify-json/logo'], {
        [file]: content,
      }),
    ).resolves.toEqual(['@iconify-json/logo']);
  });

  it('finds an import with a bundler query', async () => {
    await expect(
      findUnused(['plain-css', 'plain'], {
        'main.js': "import css from 'plain-css?inline';\n",
      }),
    ).resolves.toEqual(['plain']);
  });

  it('counts a target of the package.json imports map', async () => {
    await expect(
      findUnused(
        ['mapped-lib', 'other-lib'],
        {},
        {
          imports: { '#dep': { default: './dep.js', node: 'mapped-lib' } },
        },
      ),
    ).resolves.toEqual(['other-lib']);
  });

  it('recognizes a tool by its own config file', async () => {
    await expect(
      findUnused(['all-contributors-cli', '@changesets/cli', 'nps'], {
        '.all-contributorsrc': '{"files":["README.md"]}',
        '.changeset/config.json': '{"commit":false}',
        'package-scripts.js': 'module.exports = { scripts: {} };\n',
      }),
    ).resolves.toEqual([]);
  });

  it('guesses the command of a package that is not installed', async () => {
    await expect(
      findUnused(
        ['@unts/patch-package'],
        {},
        {
          scripts: { postinstall: 'patch-package' },
        },
      ),
    ).resolves.toEqual([]);
  });
});

describe('protection', () => {
  it('no longer protects packages that only work when imported', () => {
    for (const name of ['axios', 'zod', 'redux', 'chalk']) {
      expect(isProtectedDependency(name)).toBe(false);
    }
  });
});

describe('--fail-on-unused', () => {
  const dirty = () => makeProject(['left-pad']);

  it('exits 1 after the report, without prompting', () => {
    const { status, stdout } = runCli(dirty(), '--fail-on-unused');
    expect(status).toBe(1);
    expect(stdout).toContain('- left-pad');
    expect(stdout).not.toContain('Do you want to remove');
  });

  it('exits 1 for --json and --json --output', () => {
    const root = dirty();
    expect(runCli(root, '--fail-on-unused', '--json').status).toBe(1);
    expect(
      runCli(root, '--fail-on-unused', '--json', '--output', 'r.json').status,
    ).toBe(1);
  });

  it('exits 0 when only protected or safe packages are unused', () => {
    const root = makeProject(['typescript', 'left-pad']);
    expect(runCli(root, '--fail-on-unused', '--safe', 'left-pad').status).toBe(
      0,
    );
  });
});

describe('used packages found in real projects', () => {
  it('warns on stderr when node_modules is missing', () => {
    const { stderr, stdout } = runCli(makeProject(['left-pad']), '--json');
    expect(stderr).toContain('node_modules not found');
    expect(() => JSON.parse(stdout) as unknown).not.toThrow();
  });

  it('reads a tsconfig with comments and trailing commas', async () => {
    await expect(
      findUnused(['@types/offscreencanvas', 'typescript'], {
        'tsconfig.json':
          '{\n  // canvas\n  "compilerOptions": { "types": ["offscreencanvas",], },\n}\n',
        'src/a.ts': 'export const a: number = 1;\n',
      }),
    ).resolves.not.toContain('@types/offscreencanvas');
  });

  it.each([
    "/** @type {import('hast').Root} */\nexport const a = null;\n",
    "/** @import {Root} from 'hast' */\nexport const a = null;\n",
  ])('finds @types references in JavaScript', async (source) => {
    await expect(
      findUnused(['@types/hast'], { 'lib/a.js': source }),
    ).resolves.toEqual([]);
  });

  it('reads any tool key in package.json, but not overrides', async () => {
    await expect(
      findUnused(
        ['remark-preset-wooorm', 'left-pad'],
        {},
        {
          remarkConfig: { plugins: ['remark-preset-wooorm'] },
          overrides: { foo: 'left-pad' },
          resolutions: { 'left-pad': '1.0.0' },
        },
      ),
    ).resolves.toEqual(['left-pad']);
  });

  it.each([
    ['.eslintrc', '{"extends":["plugin:@typescript-eslint/recommended"]}'],
    ['.eslintrc.yaml', 'plugins:\n  - "@typescript-eslint"\n'],
  ])('understands the scoped plugin shorthand in %s', async (file, content) => {
    await expect(
      findUnused(['@typescript-eslint/eslint-plugin'], { [file]: content }),
    ).resolves.toEqual([]);
  });

  it('understands @scope/eslint-plugin-name in package.json', async () => {
    await expect(
      findUnused(
        ['@acme/eslint-plugin-rules'],
        {},
        {
          eslintConfig: { plugins: ['@acme/rules'] },
        },
      ),
    ).resolves.toEqual([]);
  });

  it.each([
    [{ scripts: { test: 'vitest --ui' } }, {}],
    [{}, { 'vitest.config.ts': 'export default { test: { ui: true } };\n' }],
  ])('finds @vitest/ui', async (manifest, files) => {
    await expect(
      findUnused(['vitest', '@vitest/ui'], files, manifest),
    ).resolves.not.toContain('@vitest/ui');
  });

  it('finds @astrojs/check', async () => {
    await expect(
      findUnused(
        ['@astrojs/check'],
        {},
        {
          scripts: { check: 'astro check' },
        },
      ),
    ).resolves.toEqual([]);
  });

  it.each([
    ['nuxi typecheck', '', []],
    ['npx nuxt@latest typecheck', '', []],
    ['nuxt build', 'typeCheck: true', []],
    ['nuxt build', "typeCheck: 'build'", []],
    ['nuxt build', 'typeCheck: false', ['vue-tsc']],
    ['nuxt build && npm run typecheck', '', ['vue-tsc']],
  ])('checks vue-tsc for "%s" with "%s"', async (build, option, expected) => {
    await expect(
      findUnused(
        ['vue-tsc'],
        {
          'nuxt.config.ts': `export default defineNuxtConfig({ typescript: { ${option} } });\n`,
        },
        { scripts: { build } },
      ),
    ).resolves.toEqual(expected);
  });

  it('guesses -cli and @scope/cli commands as whole words', async () => {
    await expect(
      findUnused(
        ['remark-cli', '@acme/cli', 'retext-cli'],
        {},
        {
          scripts: { a: 'remark . -o', b: 'acme build', c: 'retext-lint' },
        },
      ),
    ).resolves.toEqual(['retext-cli']);
  });
});

describe('must stay used', () => {
  it.each<[string, string, string, string]>([
    ['export * from', 'x-pkg', 'src/a.ts', "export * from 'x-pkg';\n"],
    ['export { } from', 'x-pkg', 'src/a.ts', "export { a } from 'x-pkg';\n"],
    ['dynamic import', 'x-pkg', 'src/a.js', "await import('x-pkg');\n"],
    [
      'import.meta.resolve',
      'x-pkg',
      'src/a.mjs',
      "import.meta.resolve('x-pkg');\n",
    ],
    ['require.resolve', 'x-pkg', 'a.cjs', "require.resolve('x-pkg');\n"],
    ['subpath import', 'x-pkg', 'src/a.ts', "import a from 'x-pkg/deep';\n"],
    ['import type', 'x-pkg', 'src/a.ts', "import type { A } from 'x-pkg';\n"],
    [
      '.vue',
      'x-pkg',
      'src/a.vue',
      "<script>\nimport a from 'x-pkg';\n</script>\n",
    ],
    [
      '.svelte',
      'x-pkg',
      'src/a.svelte',
      "<script>\nimport 'x-pkg';\n</script>\n",
    ],
    ['.astro', 'x-pkg', 'src/a.astro', "---\nimport a from 'x-pkg';\n---\n"],
    ['.scss @use', 'x-pkg', 'src/a.scss', "@use 'x-pkg/mixins';\n"],
    ['.css @import', 'x-pkg', 'src/a.css', "@import 'x-pkg';\n"],
    ['tsconfig extends', 'x-pkg', 'tsconfig.json', '{"extends":"x-pkg/base"}'],
    ['.mdx import', 'x-pkg', 'docs/a.mdx', "import A from 'x-pkg'\n\n# Hi\n"],
    ['workflow npx', 'x-pkg', '.github/workflows/a.yml', 'run: npx x-pkg\n'],
    [
      'object key in postcss.config.js',
      'tailwindcss-x',
      'postcss.config.js',
      "module.exports = { plugins: { 'tailwindcss-x': {}, autoprefix: {} } };\n",
    ],
    [
      'bare object key',
      'autoprefix',
      'postcss.config.js',
      'module.exports = { plugins: { autoprefix: {} } };\n',
    ],
    [
      'JSDoc import()',
      'x-pkg',
      'a.js',
      "/** @type {import('x-pkg').Config} */\nmodule.exports = {};\n",
    ],
    [
      'reference types',
      'x-pkg',
      'src/env.d.ts',
      '/// <reference types="x-pkg/client" />\n',
    ],
    [
      '@vitest-environment',
      'jsdom',
      'test/a.test.ts',
      '// @vitest-environment jsdom\nexport {};\n',
    ],
    [
      'webpack loader chain',
      'x-loader',
      'src/a.js',
      "require('x-loader!./file.css');\n",
    ],
    [
      'file that does not parse',
      'x-pkg',
      'src/a.js',
      'const = { run x-pkg <<<\n',
    ],
  ])('%s', async (_label, dependency, file, content) => {
    await expect(
      findUnused([dependency], { [file]: content }),
    ).resolves.toEqual([]);
  });
});

describe('--safe', () => {
  it('keeps the types of a safe-listed package', () => {
    const root = makeProject(['left-pad', '@types/left-pad']);
    const report = JSON.parse(
      runCli(root, '--json', '--safe', 'left-pad').stdout,
    ) as { protectedDependencies: string[]; unusedDependencies: string[] };
    expect(report.unusedDependencies).toEqual([]);
    expect(report.protectedDependencies).toEqual(['left-pad']);
  });

  it('never removes a safe-listed package', () => {
    const root = makeProject(['left-pad', 'right-pad', 'typescript']);
    // a stand-in npm that only records what it was asked to do
    const bin = makeProject([], {
      npm: '#!/bin/sh\necho "$@" > "$STUB_LOG"\n',
    });
    chmodSync(join(bin, 'npm'), 0o755);
    const log = join(bin, 'npm.log');

    const { stdout } = spawnSync(
      process.execPath,
      [
        cliPath,
        '--no-progress',
        '--aggressive',
        '--safe',
        'left-pad,typescript,not-a-dependency',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        input: 'y\n',
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          STUB_LOG: log,
        },
      },
    );

    expect(readFileSync(log, 'utf8').trim()).toBe('uninstall right-pad');
    expect(stdout.match(/- left-pad/g)).toHaveLength(1);
    expect(stdout).toContain('- left-pad [safe]');
    expect(stdout).not.toContain('not-a-dependency');

    const report = JSON.parse(
      runCli(root, '--json', '--safe', 'left-pad').stdout,
    ) as { protectedDependencies: string[]; unusedDependencies: string[] };
    expect(report.unusedDependencies).toEqual(['right-pad']);
    expect(report.protectedDependencies).toContain('left-pad');
  });
});

describe('implicit usage', () => {
  it('keeps typescript, and @types/node with it, in a TypeScript project', async () => {
    await expect(
      findUnused(['typescript', '@types/node'], {
        'src/a.mts': 'export const a = 1;\n',
      }),
    ).resolves.toEqual([]);
  });

  it('keeps @types/node in a checkJs project with no TypeScript files', async () => {
    await expect(
      findUnused(['typescript', '@types/node'], {
        'tsconfig.json': '{"compilerOptions":{"checkJs":true}}',
        'index.js': 'export const a = 1;\n',
      }),
    ).resolves.toEqual([]);
  });

  it.each([
    [{ 'tsconfig.json': '{"compilerOptions":{"importHelpers":true,},}' }, []],
    [{ 'tsconfig.json': '{"extends":"@acme/tsconfig/node"}' }, []],
    [
      {
        'tsconfig.json': '{"extends":"./base"}',
        'base.json': '{"compilerOptions":{"strict":true}}',
      },
      ['tslib'],
    ],
  ])('decides tslib from importHelpers: %j', async (files, unused) => {
    await expect(
      findUnused(['tslib'], files as unknown as Record<string, string>),
    ).resolves.toEqual(unused);
  });

  it('reads nested object keys in package.json config', async () => {
    await expect(
      findUnused(
        ['autoprefixer'],
        {},
        {
          postcss: { plugins: { autoprefixer: {} } },
        },
      ),
    ).resolves.toEqual([]);
  });

  it.each([
    [{}, { 'a.test.js': '/**\n * @jest-environment jsdom\n */\n' }],
    [{ scripts: { test: 'jest --env=jsdom' } }, {}],
    [{ scripts: { test: 'jest --env jsdom' } }, {}],
  ])('finds jest environments: %j %j', async (manifest, files) => {
    await expect(
      findUnused(
        ['jest-environment-jsdom'],
        files as Record<string, string>,
        manifest,
      ),
    ).resolves.toEqual([]);
  });

  it('finds a conventional-changelog preset in a nested package.json', async () => {
    await expect(
      findUnused(['conventional-changelog-angular'], {
        'packages/a/package.json':
          '{"scripts":{"changelog":"conventional-changelog -p angular -i CHANGELOG.md"}}',
      }),
    ).resolves.toEqual([]);
  });
});

describe('config files named after a tool', () => {
  it.each([
    ['eslint-remote-tester', 'test/eslint-remote-tester.config.js'],
    ['@acme/sweeper', '.sweeperrc.json'],
    ['sweeper', '.sweeperrc'],
  ])('finds %s by %s', async (dependency, file) => {
    await expect(findUnused([dependency], { [file]: '{}\n' })).resolves.toEqual(
      [],
    );
  });

  it('does not match a longer tool name', async () => {
    await expect(
      findUnused(['sweeper'], { 'sweeper-pro.config.js': '{}\n' }),
    ).resolves.toEqual(['sweeper']);
  });
});

describe('ESLint short names', () => {
  const flagged = (dependency: string, files: Record<string, string>) =>
    findUnused(['eslint', dependency], files).then((unused) =>
      unused.includes(dependency),
    );

  it('does not read the import keyword as eslint-plugin-import', async () => {
    await expect(
      flagged('eslint-plugin-import', {
        'eslint.config.js':
          "import js from '@eslint/js';\nexport default [js];\n",
      }),
    ).resolves.toBe(true);
  });

  it('reads every file of a shared config package', async () => {
    await expect(
      findUnused(
        ['eslint', 'eslint-plugin-react'],
        { 'rules/react.js': "module.exports = { plugins: ['react'] };\n" },
        { name: 'eslint-config-acme' },
      ),
    ).resolves.not.toContain('eslint-plugin-react');
  });

  it.each([
    ['eslint-plugin-import', '.eslintrc', 'plugins:\n  - import\n'],
    ['eslint-plugin-import', '.eslintrc.yml', 'rules:\n  import/first: 2\n'],
    ['eslint-plugin-import', '.eslintrc.yml', 'plugins: [react, import]\n'],
    [
      'eslint-plugin-import',
      'eslint.config.js',
      "export default [{ rules: { 'import/first': 2 } }];\n",
    ],
    ['eslint-config-standard', '.eslintrc.yaml', 'extends: standard\n'],
    ['eslint-formatter-pretty', 'ci/.eslintrc.json', '{"extends":"x"}'],
  ])('still finds %s in %s', async (dependency, file, content) => {
    const scripts =
      dependency === 'eslint-formatter-pretty'
        ? { scripts: { lint: 'eslint --format=pretty .' } }
        : {};
    await expect(
      findUnused(['eslint', dependency], { [file]: content }, scripts),
    ).resolves.not.toContain(dependency);
  });
});

describe('plugins a tool loads by itself', () => {
  const karmaConfig = {
    'karma.conf.js': "module.exports = (c) => c.set({ browsers: ['X'] });\n",
  };
  const gruntfile = {
    'Gruntfile.js':
      "module.exports = (grunt) => require('load-grunt-tasks')(grunt);\n",
  };

  it.each([
    ['astro', 'sharp', 'sharp-cli', {}],
    ['next', 'sharp', 'sharp-cli', {}],
    ['size-limit', '@size-limit/file', '@size-limit-extra/file', {}],
    ['size-limit', 'size-limit-node-esbuild', 'size-limiter-file', {}],
    ['hexo', 'hexo-renderer-marked', 'hexo-theme-landscape', {}],
    ['hexo', '@acme/hexo-generator-x', '@acme/hexo-theme-x', {}],
    ['@vue/cli-service', '@vue/cli-plugin-babel', '@vue/cli-pluginbabel', {}],
    ['@vue/cli-service', 'vue-cli-plugin-i18n', 'vue-cli-plugins-i18n', {}],
    ['@vue/cli-service', '@acme/vue-cli-plugin-x', '@acme/cli-plugin-x', {}],
    ['karma', 'karma-chrome-launcher', 'karma-cli', karmaConfig],
    ['load-grunt-tasks', 'grunt-contrib-uglify', 'grunt-cli', gruntfile],
    ['load-grunt-tasks', '@acme/grunt-thing', 'gruntish-thing', gruntfile],
  ])(
    '%s loads %s but not %s',
    async (parent, plugin, nearMiss, files: Record<string, string>) => {
      await expect(findUnused([parent, plugin], files)).resolves.not.toContain(
        plugin,
      );
      await expect(findUnused([plugin], files)).resolves.toContain(plugin);
      await expect(findUnused([parent, nearMiss], files)).resolves.toContain(
        nearMiss,
      );
    },
  );

  it.each([
    ['size-limit', '@size-limit/file', 'peerDependencies'],
    ['hexo', 'hexo-server', 'peerDependencies'],
  ])('%s does not read %s from %s', async (parent, plugin, field) => {
    await expect(
      findUnused([parent], {}, { [field]: { [plugin]: '1.0.0' } }),
    ).resolves.toContain(plugin);
  });

  it.each([
    ['a list of its own', { 'karma.conf.js': 'c.set({ plugins: [] });\n' }],
    ['no config found', {}],
  ])('keeps flagging a karma plugin with %s', async (_case, files) => {
    await expect(
      findUnused(
        ['karma', 'karma-chrome-launcher'],
        files as Record<string, string>,
      ),
    ).resolves.toContain('karma-chrome-launcher');
  });

  it.each([
    ['is never called', 'module.exports = () => {};\n'],
    [
      'has its own pattern',
      "require('load-grunt-tasks')(grunt, { pattern: 'x-*' });\n",
    ],
  ])(
    'keeps flagging a grunt plugin when load-grunt-tasks %s',
    async (_case, content) => {
      await expect(
        findUnused(['load-grunt-tasks', 'grunt-contrib-uglify'], {
          'Gruntfile.js': content,
        }),
      ).resolves.toContain('grunt-contrib-uglify');
    },
  );

  it.each([
    ['root', 'member', []],
    ['member', 'root', ['@size-limit/file']],
  ])(
    'with size-limit in the %s and the plugin in the %s',
    (parentAt, _pluginAt, expected) => {
      const inRoot = parentAt === 'root' ? 'size-limit' : '@size-limit/file';
      const inMember = parentAt === 'root' ? '@size-limit/file' : 'size-limit';
      const root = makeProject(
        [inRoot],
        {
          'packages/a/package.json': JSON.stringify({
            devDependencies: { [inMember]: '1.0.0' },
            name: 'a',
          }),
        },
        { workspaces: ['packages/*'] },
      );
      expect(
        cliUnused(root).filter((name) => name === '@size-limit/file'),
      ).toEqual(expected);
    },
  );
});
