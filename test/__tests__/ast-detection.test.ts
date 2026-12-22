// Regression tests for the Babel 8 parser and AST changes. Nothing Babel is mocked.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isDependencyUsedInFile } from '../../src/helpers.js';

const context = { projectRoot: '', scripts: {}, configs: {} } as any;

describe('AST detection with the real Babel parser', () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'depsweep-ast-'));
  });

  afterAll(async () => {
    await rm(directory, { force: true, recursive: true });
  });

  async function isUsed(dependency: string, file: string, content: string) {
    const filePath = path.join(directory, file);
    await writeFile(filePath, content);
    return isDependencyUsedInFile(dependency, filePath, context);
  }

  // Syntax that needed an explicit parser plugin in Babel 7. A parse error is
  // swallowed, so detecting the trailing static import proves the file parsed.
  it.each([
    ['class properties', 'ts', 'class A { static x = 1; #y = 2; }'],
    ['dynamic import', 'ts', 'const load = (name: string) => import(name);'],
    ['export * as namespace', 'ts', 'export * as ns from "./other";'],
    ['export default from', 'ts', 'export v from "./other";'],
    ['import.meta', 'ts', 'const here = import.meta.url;'],
    ['legacy decorators', 'ts', '@sealed class B { @log() run() {} }'],
    ['JSX', 'tsx', 'export const C = () => <div />;'],
  ])('parses %s', async (_name, extension, syntax) => {
    const content = `import value from "some-dep";\n${syntax}\n`;

    await expect(
      isUsed('some-dep', `syntax.${extension}`, content),
    ).resolves.toBe(true);
  });

  // The comment keeps the text pre-filter from matching, so only the
  // TSImportType node can find these.
  it('finds a dependency used only through an import() type', async () => {
    const content = 'export type A = import(/* c */ "typed-dep").Foo;\n';

    await expect(isUsed('typed-dep', 'type.ts', content)).resolves.toBe(true);
    await expect(isUsed('other-dep', 'type.ts', content)).resolves.toBe(false);
  });

  it('maps an import() type to its @types package', async () => {
    const content = 'export let a: import("typed-dep").Foo;\n';

    await expect(
      isUsed('@types/typed-dep', 'types-pkg.ts', content),
    ).resolves.toBe(true);
  });

  it.each([
    ['require()', 'const a = require("some-dep");'],
    ['import = require()', 'import a = require("some-dep");'],
  ])('finds %s', async (_name, content) => {
    await expect(isUsed('some-dep', 'cjs.ts', content)).resolves.toBe(true);
  });
});
