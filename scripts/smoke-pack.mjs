#!/usr/bin/env node

/**
 * Smoke test of the published artifact: `npm pack`, install the tarball into a
 * fresh directory, then run the installed `depsweep` bin against a generated
 * project with one used and one unused dependency. Requires a built dist/.
 *
 * Usage: node scripts/smoke-pack.mjs [--expect-unused <name>]
 * --expect-unused overrides the expectation, to prove the check can fail.
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USED = 'smoke-used-dep';
const UNUSED = 'smoke-unused-dep';

/** Problems with a `depsweep --json` report; an empty list means it passed. */
export function reportProblems(stdout, expectedUnused, expectedVersion) {
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    return [`--json output is not JSON: ${JSON.stringify(stdout)}`];
  }

  const problems = [];
  const unused = JSON.stringify(report.unusedDependencies);
  if (unused !== JSON.stringify(expectedUnused)) {
    problems.push(
      `unusedDependencies is ${unused}, expected ${JSON.stringify(expectedUnused)}`,
    );
  }
  if (report.totalDependencies !== 2) {
    problems.push(
      `totalDependencies is ${report.totalDependencies}, expected 2`,
    );
  }
  if (report.version !== expectedVersion) {
    problems.push(`version is ${report.version}, expected ${expectedVersion}`);
  }
  return problems;
}

function run(command, arguments_, cwd) {
  return execFileSync(command, arguments_, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 300_000,
  });
}

function writeProject(directory, packageJson, files = {}) {
  mkdirSync(directory);
  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify(packageJson, null, 2),
  );
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(directory, name), content);
  }
}

function smoke(expectedUnused) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const scratch = mkdtempSync(path.join(tmpdir(), 'depsweep-smoke-'));
  try {
    run('npm', ['pack', '--pack-destination', scratch], root);
    const tarball = readdirSync(scratch).find((file) => file.endsWith('.tgz'));
    if (tarball === undefined) {
      return ['npm pack produced no tarball'];
    }

    const consumer = path.join(scratch, 'consumer');
    writeProject(consumer, { name: 'consumer', private: true });
    run(
      'npm',
      ['install', '--no-audit', '--no-fund', path.join(scratch, tarball)],
      consumer,
    );

    const fixture = path.join(scratch, 'fixture');
    writeProject(
      fixture,
      {
        name: 'fixture',
        version: '1.0.0',
        dependencies: { [USED]: '1.0.0', [UNUSED]: '1.0.0' },
      },
      { 'main.ts': `import used from '${USED}';\n\nused();\n` },
    );

    // The bin symlink, exactly as a user runs it.
    const bin = path.join(consumer, 'node_modules', '.bin', 'depsweep');
    const problems = [];

    const help = run(bin, ['--help'], fixture);
    console.log(help);
    if (!help.includes('Usage: depsweep')) {
      problems.push('--help did not print the usage text');
    }

    const report = run(bin, ['--json', '--quick-check', '--dry-run'], fixture);
    console.log(report);
    const { version } = JSON.parse(
      readFileSync(path.join(root, 'package.json'), 'utf8'),
    );
    return [...problems, ...reportProblems(report, expectedUnused, version)];
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

const invoked =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invoked) {
  const flag = process.argv.indexOf('--expect-unused');
  const expected = flag === -1 ? UNUSED : process.argv[flag + 1];
  const problems = smoke([expected]);
  if (problems.length > 0) {
    console.error(`smoke-pack FAILED:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log('smoke-pack passed');
}
