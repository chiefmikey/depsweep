import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

import { FILE_PATTERNS } from './constants.js';
import { readWorkspace, relativeInside } from './workspaces.js';

// npm only: pnpm and yarn run files from the repository (.pnpmfile.cjs,
// yarnPath) even with --ignore-scripts. --git and --allow-git stop a git
// dependency from doing the same through npm; see requireSafeNpm.
const INSTALL_COMMAND =
  'npm install --ignore-scripts --legacy-peer-deps --no-audit --no-fund --git=git --allow-git=none';

const DEPENDENCY_FIELDS = new Set([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]);
const OVERRIDE_FIELDS = new Set(['overrides', 'resolutions']);
const LOCK_FILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'];

/** Catalog name ("default" for the unnamed one) to package name to version. */
export type Catalogs = ReadonlyMap<string, ReadonlyMap<string, string>>;

export interface RewriteOptions {
  readonly catalogs: Catalogs;
  /**
   * What `workspaces` becomes: left alone when undefined, removed when empty.
   */
  readonly workspaces?: readonly string[];
}

interface Manifest {
  readonly file: string;
  readonly original: Buffer;
  readonly content: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The range a yarn "patch:name@range#file" spec patches, or "*". */
function patchedRange(spec: string): string {
  const locator = spec.slice('patch:'.length).split('#')[0] ?? '';
  // From 1, so the "@" of a scope is not taken as the separator
  const separator = locator.indexOf('@', 1);
  if (separator === -1) {
    return '*';
  }
  try {
    const range = decodeURIComponent(locator.slice(separator + 1)).replace(
      /^npm:(?=[^@]*$)/u,
      '',
    );
    return range === '' ? '*' : range;
  } catch {
    return '*';
  }
}

/** A version npm accepts for `spec`, or undefined to drop the entry. */
function npmSpec(
  name: string,
  spec: string,
  catalogs: Catalogs,
  fromCatalog = false,
): string | undefined {
  if (/^(?:link|portal|exec):/u.test(spec)) {
    return undefined;
  }
  if (spec.startsWith('workspace:')) {
    return '*';
  }
  if (spec.startsWith('patch:')) {
    return npmSpec(name, patchedRange(spec), catalogs, fromCatalog);
  }
  if (spec.startsWith('catalog:')) {
    const named = spec.slice('catalog:'.length);
    const catalog = named === '' ? 'default' : named;
    const entry = catalogs.get(catalog)?.get(name);
    // An entry pointing at a catalog again could loop
    return entry === undefined || fromCatalog
      ? '*'
      : npmSpec(name, entry, catalogs, true);
  }
  return spec;
}

/** The package an override key is about: "a/b@1" and "**\/b" both mean "b". */
function overriddenName(key: string): string {
  const segments = key.split('/');
  const last = segments.at(-1) ?? key;
  const scope = segments.at(-2);
  const name = scope?.startsWith('@') === true ? `${scope}/${last}` : last;
  // From 1, so the "@" of a scope is not taken for a range
  const range = name.indexOf('@', 1);
  return range === -1 ? name : name.slice(0, range);
}

function rewriteSpecs(
  entries: Record<string, unknown>,
  catalogs: Catalogs,
  nameOf: (key: string) => string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(entries).flatMap(([key, value]): [string, unknown][] => {
      if (typeof value === 'string') {
        const spec = npmSpec(nameOf(key), value, catalogs);
        return spec === undefined ? [] : [[key, spec]];
      }
      if (!isRecord(value)) {
        return [[key, value]];
      }
      // Nested npm override: "." stands for the enclosing package
      const nested = rewriteSpecs(value, catalogs, (child) =>
        child === '.' ? nameOf(key) : overriddenName(child),
      );
      return Object.keys(nested).length === 0 && Object.keys(value).length > 0
        ? []
        : [[key, nested]];
    }),
  );
}

/** A copy of a package.json that npm can install; the input is not changed. */
export function rewriteManifest(
  manifest: Readonly<Record<string, unknown>>,
  { catalogs, workspaces }: RewriteOptions,
): Record<string, unknown> {
  const rewritten = Object.fromEntries(
    Object.entries(manifest)
      .filter(([field]) => field !== 'devEngines')
      .map(([field, value]): [string, unknown] => {
        if (!isRecord(value)) {
          return [field, value];
        }
        if (DEPENDENCY_FIELDS.has(field)) {
          return [field, rewriteSpecs(value, catalogs, (name) => name)];
        }
        return OVERRIDE_FIELDS.has(field)
          ? [field, rewriteSpecs(value, catalogs, overriddenName)]
          : [field, value];
      }),
  );
  if (workspaces !== undefined) {
    if (workspaces.length === 0) {
      delete rewritten.workspaces;
    } else {
      rewritten.workspaces = [...workspaces];
    }
  }
  return rewritten;
}

/**
 * The bytes of a regular file that really is inside the clone, or undefined: a
 * repository can commit a link to any file on this machine.
 */
async function readOwnFile(
  realRoot: string,
  file: string,
): Promise<Buffer | undefined> {
  try {
    const stats = await lstat(file);
    return stats.isFile() &&
      relativeInside(realRoot, await realpath(file)) !== undefined
      ? await readFile(file)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseRecord(
  content: Buffer | undefined,
  parse: (text: string) => unknown,
): Record<string, unknown> | undefined {
  if (content === undefined) {
    return undefined;
  }
  try {
    const value = parse(content.toString('utf8').replace(/^\uFEFF/u, ''));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readManifest(
  realRoot: string,
  directory: string,
): Promise<Manifest | undefined> {
  const file = path.join(directory, FILE_PATTERNS.PACKAGE_JSON);
  const original = await readOwnFile(realRoot, file);
  const content = parseRecord(original, JSON.parse);
  return original === undefined || content === undefined
    ? undefined
    : { content, file, original };
}

/** Catalogs from pnpm, yarn and bun; the first to define an entry wins. */
async function readCatalogs(
  realRoot: string,
  rootManifest: Readonly<Record<string, unknown>>,
): Promise<Catalogs> {
  const readYaml = async (
    name: string,
  ): Promise<Record<string, unknown> | undefined> =>
    parseRecord(
      await readOwnFile(realRoot, path.join(realRoot, name)),
      parseYaml,
    );
  const sources = [
    await readYaml('pnpm-workspace.yaml'),
    await readYaml('.yarnrc.yml'),
    rootManifest.workspaces,
    rootManifest,
  ].filter((source) => isRecord(source));

  const catalogs = new Map<string, Map<string, string>>();
  const add = (catalog: string, entries: unknown): void => {
    if (!isRecord(entries)) {
      return;
    }
    const known = catalogs.get(catalog) ?? new Map<string, string>();
    for (const [name, version] of Object.entries(entries)) {
      if (typeof version === 'string' && !known.has(name)) {
        known.set(name, version);
      }
    }
    catalogs.set(catalog, known);
  };
  for (const source of sources) {
    add('default', source.catalog);
    const named = source.catalogs;
    if (isRecord(named)) {
      for (const [catalog, entries] of Object.entries(named)) {
        add(catalog, entries);
      }
    }
  }
  return catalogs;
}

type Member = Manifest & { readonly relative: string };

async function readMember(
  realRoot: string,
  directory: string,
): Promise<Member | undefined> {
  const relative = relativeInside(realRoot, directory);
  // npm reads each workspace entry as a glob, so a directory named "{..,a}"
  // would reach outside the clone
  if (relative === undefined || /^[!#]|[*?[\]{}()|\\]/u.test(relative)) {
    return undefined;
  }
  const manifest = await readManifest(realRoot, directory);
  return manifest === undefined ? undefined : { ...manifest, relative };
}

/** The member packages npm should link, one per name. */
async function readMembers(
  realRoot: string,
  packages: readonly string[],
): Promise<Member[]> {
  const found = await Promise.all(
    packages.map((directory) => readMember(realRoot, directory)),
  );
  const members = new Map<string, Member>();
  for (const member of found.filter((item) => item !== undefined)) {
    const { name } = member.content;
    const key =
      typeof name === 'string' && name !== ''
        ? name
        : path.basename(path.dirname(member.file));
    if (!members.has(key)) {
      members.set(key, member);
    }
  }
  return [...members.values()];
}

/**
 * npm writes through a committed lock file link, and into a committed
 * node_modules, so neither may point outside the clone.
 */
async function removeInstallTargets(directory: string): Promise<void> {
  rmSync(path.join(directory, 'node_modules'), {
    force: true,
    recursive: true,
  });
  for (const name of LOCK_FILES) {
    const file = path.join(directory, name);
    // eslint-disable-next-line no-await-in-loop -- three cheap lookups
    const stats = await lstat(file).catch(() => null);
    if (stats?.isSymbolicLink() === true) {
      rmSync(file);
    }
  }
}

function warn(message: string): void {
  // stderr, so it still shows under --json, where stdout is silenced
  process.stderr.write(`Warning: ${message}\n`);
}

/**
 * Replace the manifests npm would refuse, recording each original in `replaced`
 * before anything is written over it.
 */
async function rewriteProject(
  realRoot: string,
  replaced: Manifest[],
): Promise<void> {
  const root = await readManifest(realRoot, realRoot);
  // Unreadable JSON is left for npm to reject
  if (root === undefined) {
    return;
  }
  const workspace = await readWorkspace(realRoot);
  const members = await readMembers(realRoot, workspace?.packages ?? []);
  await Promise.all(
    members.map((member) => removeInstallTargets(path.dirname(member.file))),
  );
  const catalogs = await readCatalogs(realRoot, root.content);
  const workspaces =
    workspace === undefined
      ? undefined
      : members.map((member) => member.relative);
  const plans: [Manifest, RewriteOptions][] = [
    [root, { catalogs, workspaces }],
    ...members.map((member): [Manifest, RewriteOptions] => [
      member,
      { catalogs, workspaces: [] },
    ]),
  ];
  for (const [manifest, options] of plans) {
    const next = rewriteManifest(manifest.content, options);
    if (JSON.stringify(next) !== JSON.stringify(manifest.content)) {
      replaced.push(manifest);
      // eslint-disable-next-line no-await-in-loop -- one by one, so no write is still pending when the originals go back
      await writeFile(manifest.file, `${JSON.stringify(next, null, 2)}\n`);
    }
  }
}

async function restore(replaced: readonly Manifest[]): Promise<void> {
  for (const { file, original } of replaced) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one failure must not stop the rest
      await writeFile(file, original);
    } catch {
      warn(`could not restore ${file}.`);
    }
  }
}

/**
 * Refuse an npm that runs repository code even with --ignore-scripts: before
 * 11.9 it does not know --allow-git, and older ones, npm 10 included, also run
 * the "prepare" script of workspace members and local folder dependencies.
 */
function requireSafeNpm(directory: string): void {
  // Asked in the clone, where the version can differ (corepack)
  const version = execSync('npm --version', {
    cwd: directory,
    encoding: 'utf8',
    env: process.env,
    stdio: 'pipe',
  }).trim();
  const [major = 0, minor = 0] = version.split('.').map(Number);
  // Negated, so that a version it cannot read is refused too
  if (!(major > 11 || (major === 11 && minor >= 9))) {
    throw new Error(
      `A remote scan needs npm 11.9 or newer to install safely, but found npm ${version}. Update it with: npm install -g npm@11`,
    );
  }
}

/**
 * Install a cloned repository's dependencies without running any of its code.
 * Throws when the npm on this machine cannot do that.
 */
export async function installUntrustedProject(
  directory: string,
): Promise<void> {
  // A project .npmrc can point npm at a program or a registry of its choosing
  rmSync(path.join(directory, '.npmrc'), { force: true, recursive: true });
  requireSafeNpm(directory);

  const replaced: Manifest[] = [];
  try {
    const realRoot = await realpath(directory);
    await removeInstallTargets(realRoot);

    // Without its own package.json npm would read, and write, one elsewhere
    const rootFile = path.join(realRoot, FILE_PATTERNS.PACKAGE_JSON);
    if ((await readOwnFile(realRoot, rootFile)) === undefined) {
      throw new Error('package.json is not a file inside the project');
    }
    await rewriteProject(realRoot, replaced);
    execSync(INSTALL_COMMAND, {
      cwd: realRoot,
      env: process.env,
      stdio: 'pipe',
      // A large monorepo can take well over five minutes on a busy machine
      timeout: 900_000,
    });
  } catch {
    warn('dependency installation failed. Results may be incomplete.');
  } finally {
    await restore(replaced);
  }
}
