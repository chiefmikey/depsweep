import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The script is ESM and jest runs these tests as CommonJS, so call it through node.
const script = pathToFileURL(
  path.resolve(__dirname, '../../scripts/smoke-pack.mjs'),
).href;

function reportProblems(stdout: string): string[] {
  const code = `import { reportProblems } from ${JSON.stringify(script)};
console.log(JSON.stringify(reportProblems(${JSON.stringify(stdout)}, ["b"], "2.0.0")));`;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
    }),
  );
}

const report = (unusedDependencies: string[], version = '2.0.0') =>
  JSON.stringify({ totalDependencies: 2, unusedDependencies, version });

describe('smoke-pack report check', () => {
  it('accepts exactly the unused dependency', () => {
    expect(reportProblems(report(['b']))).toEqual([]);
  });

  it.each([
    ['nothing reported', report([])],
    ['the used dependency reported too', report(['a', 'b'])],
    ["another version's number", report(['b'], '1.0.0')],
    ['no output at all (a bin that does nothing)', ''],
  ])('rejects: %s', (_name, stdout) => {
    expect(reportProblems(stdout).length).toBeGreaterThan(0);
  });
});
