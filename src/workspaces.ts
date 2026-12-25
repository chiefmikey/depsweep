import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

import { FILE_PATTERNS } from './constants.js';
import { globby } from './glob.js';

export interface Workspace {
  /** Absolute path of the directory that declares the workspace. */
  readonly root: string;
  /** Absolute paths of the member packages, sorted, without the root itself. */
  readonly packages: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

async function readField(
  file: string,
  field: string,
  parse: (text: string) => unknown,
): Promise<unknown> {
  try {
    const content = parse(await readFile(file, 'utf8'));
    return isRecord(content)
      ? Object.entries(content).find(([key]) => key === field)?.[1]
      : undefined;
  } catch {
    return undefined;
  }
}

/** Member globs declared for pnpm, npm, yarn, bun or lerna, in that order. */
export async function readWorkspacePatterns(
  directory: string,
): Promise<string[]> {
  const pnpm = stringList(
    await readField(
      path.join(directory, 'pnpm-workspace.yaml'),
      'packages',
      parseYaml,
    ),
  );
  if (pnpm.length > 0) {
    return pnpm;
  }
  const declared = await readField(
    path.join(directory, FILE_PATTERNS.PACKAGE_JSON),
    'workspaces',
    JSON.parse,
  );
  const members = stringList(isRecord(declared) ? declared.packages : declared);
  if (members.length > 0) {
    return members;
  }
  return stringList(
    await readField(path.join(directory, 'lerna.json'), 'packages', JSON.parse),
  );
}

/** `target` relative to `directory` with "/" separators, or undefined when outside it. */
export function relativeInside(
  directory: string,
  target: string,
): string | undefined {
  const relative = path.relative(directory, target);
  return relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
    ? undefined
    : relative.split(path.sep).join('/');
}

/**
 * Whether a member glob can only match below the root. A cloned repository can
 * declare "../*", which must not even be searched. The glob library drops
 * backslashes when it picks where to start, so ".\./*" is the same thing.
 */
export function staysInside(pattern: string): boolean {
  return (
    !pattern.replaceAll('\\', '').includes('..') &&
    !/^!?(?:[/\\]|[a-z]:)/iu.test(pattern)
  );
}

/** The workspace declared in `directory`, or undefined when it declares none. */
export async function readWorkspace(
  directory: string,
): Promise<Workspace | undefined> {
  const declared = await readWorkspacePatterns(directory);
  if (declared.length === 0) {
    return undefined;
  }
  const patterns = declared.filter(staysInside);
  if (patterns.every((pattern) => pattern.startsWith('!'))) {
    return { packages: [], root: path.resolve(directory) };
  }
  const manifests = await globby(
    patterns.map((pattern) => {
      const negation = pattern.startsWith('!') ? '!' : '';
      const members = pattern
        .slice(negation.length)
        .replace(/^\.\//u, '')
        .replace(/\/+$/u, '');
      return `${negation}${members}/${FILE_PATTERNS.PACKAGE_JSON}`;
    }),
    {
      absolute: true,
      cwd: directory,
      expandDirectories: false,
      followSymbolicLinks: false,
      ignore: ['**/node_modules/**'],
    },
  );

  // A manifest can be a link to a file elsewhere, so only those that really
  // live in the workspace count.
  const realRoot = await realpath(directory);
  const packages = new Set<string>();
  for (const manifest of manifests) {
    // eslint-disable-next-line no-await-in-loop -- a handful of cheap lookups
    const real = await realpath(manifest);
    const member = path.dirname(path.resolve(manifest));
    if (
      relativeInside(realRoot, real) !== undefined &&
      member !== path.resolve(directory)
    ) {
      packages.add(member);
    }
  }
  return {
    // eslint-disable-next-line unicorn/no-array-sort -- toSorted() needs the ES2023 lib
    packages: [...packages].sort((a, b) => a.localeCompare(b, 'en')),
    root: path.resolve(directory),
  };
}

/** The workspace `directory` belongs to, as its root or as a member. */
export async function findWorkspace(
  directory: string,
): Promise<Workspace | undefined> {
  const start = path.resolve(directory);
  let current = start;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- walks up one level at a time
    const workspace = await readWorkspace(current);
    if (
      workspace !== undefined &&
      (current === start || workspace.packages.includes(start))
    ) {
      return workspace;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * Matcher for user ignore patterns, given paths relative to where depsweep
 * runs. "dir", "dir/" and "dir/**" all cover the folder and its contents.
 */
export function ignoreMatcher(
  patterns: readonly string[],
): (relativePath: string) => boolean {
  const globs = patterns.flatMap((pattern) => {
    const trimmed = pattern
      .replace(/^\.\//u, '')
      .replace(/(?:\/\*\*)?\/*$/u, '');
    return trimmed === '' ? [] : [trimmed, `${trimmed}/**`];
  });
  return globs.length === 0 ? () => false : picomatch(globs, { dot: true });
}
