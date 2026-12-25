import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { FILE_PATTERNS, isProtectedDependency } from './constants.js';
import { customSort } from './helpers.js';
import type { DependencyContext, DependencyInfo } from './interfaces.js';
import {
  getDependencies,
  getDependencyInfo,
  getPackageContext,
  getSourceFiles,
} from './utils.js';
import { ignoreMatcher, relativeInside, type Workspace } from './workspaces.js';

export interface ScanPackage {
  readonly dependencies: string[];
  readonly directory: string;
  readonly manifest: Record<string, unknown>;
  readonly name: string;
  readonly packageJsonPath: string;
  /** Posix path from the workspace root, "." for the root itself. */
  readonly path: string;
}

export interface ScanPlan {
  /** Where depsweep runs; --ignore patterns are relative to it. */
  readonly directory: string;
  readonly ignore: string[];
  /** Set when the package belongs to a workspace that has members. */
  readonly workspaceRoot: string | undefined;
  readonly isWorkspaceScan: boolean;
  /** The package depsweep runs on first, then the members of a workspace scan. */
  readonly packages: readonly [ScanPackage, ...ScanPackage[]];
  /** Every member of the workspace, scanned or not. */
  readonly memberDirectories: readonly string[];
  readonly rootDependencies: readonly string[];
  /** Directory of every named member of the workspace, scanned or not. */
  readonly workspacePackages: ReadonlyMap<string, string>;
  /** Which members declare each dependency (workspace scans only). */
  readonly declaredBy: ReadonlyMap<string, readonly string[]>;
}

export interface ScanRules {
  readonly safe: readonly string[];
  readonly aggressive: boolean;
}

export interface PackageScan extends ScanPackage {
  readonly depInfoMap: Map<string, DependencyInfo>;
  /** Unused and removable. */
  readonly unusedDependencies: string[];
  /** Unused, but held back by --safe or the protected list. */
  readonly protectedUnused: string[];
}

interface ScanFiles {
  readonly own: ReadonlyMap<string, string[]>;
  /** Files in the workspace root itself, which configure the members too. */
  readonly shared: string[];
}

interface Analysis {
  readonly context: DependencyContext;
  readonly files: string[];
}

// Lists and pins versions of packages (catalogs), which is not using them.
const PNPM_WORKSPACE_FILE = 'pnpm-workspace.yaml';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A broken manifest in one member must not end the whole scan.
async function readManifest(
  packageJsonPath: string,
): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(packageJsonPath, 'utf8'));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function loadPackage(
  directory: string,
  base: string,
  manifest: Record<string, unknown>,
): Promise<ScanPackage> {
  const packageJsonPath = path.join(directory, FILE_PATTERNS.PACKAGE_JSON);
  const dependencies = await getDependencies(packageJsonPath);
  dependencies.sort(customSort);
  const relative = relativeInside(base, directory) ?? '';
  return {
    dependencies,
    directory,
    manifest,
    name:
      typeof manifest.name === 'string'
        ? manifest.name
        : path.basename(directory),
    packageJsonPath,
    path: relative === '' ? '.' : relative,
  };
}

function relativePosix(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join('/');
}

// The manifest of every member of the workspace, by directory.
async function readMemberManifests(
  directories: readonly string[],
): Promise<Map<string, Record<string, unknown>>> {
  const manifests = new Map<string, Record<string, unknown>>();
  for (const directory of directories) {
    manifests.set(
      directory,
      // eslint-disable-next-line no-await-in-loop -- one small file per member
      await readManifest(path.join(directory, FILE_PATTERNS.PACKAGE_JSON)),
    );
  }
  return manifests;
}

// The members of a workspace root scan, without those --ignore covers.
async function loadMembers(
  root: string,
  manifests: ReadonlyMap<string, Record<string, unknown>>,
  isIgnored: (relativePath: string) => boolean,
): Promise<{
  members: ScanPackage[];
  declaredBy: Map<string, string[]>;
}> {
  const members: ScanPackage[] = [];
  const declaredBy = new Map<string, string[]>();
  for (const [directory, manifest] of manifests) {
    // eslint-disable-next-line no-await-in-loop -- keeps warnings in path order
    const member = await loadPackage(directory, root, manifest);
    for (const dependency of member.dependencies) {
      const declaring = declaredBy.get(dependency) ?? [];
      declaring.push(directory);
      declaredBy.set(dependency, declaring);
    }
    const relative = relativePosix(root, directory);
    // The second test covers "dir/*", which names the contents only.
    if (!isIgnored(relative) && !isIgnored(`${relative}/_`)) {
      members.push(member);
    }
  }
  return { declaredBy, members };
}

export async function planScan(options: {
  readonly directory: string;
  readonly ignore: string[];
  readonly workspace: Workspace | undefined;
}): Promise<ScanPlan> {
  const { ignore } = options;
  const directory = path.resolve(options.directory);
  const workspace =
    options.workspace !== undefined && options.workspace.packages.length > 0
      ? options.workspace
      : undefined;
  const workspaceRoot = workspace?.root;
  const isWorkspaceScan = workspaceRoot === directory;

  // The package being scanned must be valid JSON; this throws when it is not.
  const manifestText = await readFile(
    path.join(directory, FILE_PATTERNS.PACKAGE_JSON),
    'utf8',
  );
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- JSON.parse returns any; package.json is an object
  const manifest = JSON.parse(manifestText) as Record<string, unknown>;
  const primary = await loadPackage(
    directory,
    workspaceRoot ?? directory,
    manifest,
  );

  const memberDirectories = workspace?.packages ?? [];
  const manifests = await readMemberManifests(memberDirectories);
  const { declaredBy, members } = isWorkspaceScan
    ? await loadMembers(directory, manifests, ignoreMatcher(ignore))
    : { declaredBy: new Map<string, string[]>(), members: [] };

  let rootDependencies: string[] = [];
  if (isWorkspaceScan) {
    rootDependencies = primary.dependencies;
  } else if (workspaceRoot !== undefined) {
    const rootPackageJson = path.join(
      workspaceRoot,
      FILE_PATTERNS.PACKAGE_JSON,
    );
    if (existsSync(rootPackageJson)) {
      rootDependencies = await getDependencies(rootPackageJson);
    }
  }

  return {
    declaredBy,
    directory,
    ignore,
    isWorkspaceScan,
    memberDirectories,
    packages: [primary, ...members],
    rootDependencies,
    workspacePackages: new Map(
      [...manifests].flatMap(([member, { name }]) =>
        typeof name === 'string' ? [[name, member] as const] : [],
      ),
    ),
    workspaceRoot,
  };
}

async function listFiles(
  plan: ScanPlan,
  directory: string,
  shallow = false,
): Promise<string[]> {
  if (directory === plan.directory) {
    return getSourceFiles(directory, plan.ignore, { shallow });
  }
  const isIgnored = ignoreMatcher(plan.ignore);
  const files = await getSourceFiles(directory, [], { shallow });
  return files.filter(
    (file) => !isIgnored(relativePosix(plan.directory, file)),
  );
}

/** A package's files, without those of members nested inside it. */
async function listOwnFiles(
  plan: ScanPlan,
  directory: string,
): Promise<string[]> {
  const files = await listFiles(plan, directory);
  const nested = plan.memberDirectories.filter(
    (member) =>
      member !== directory && relativeInside(directory, member) !== undefined,
  );
  return nested.length === 0
    ? files
    : files.filter((file) =>
        nested.every((member) => relativeInside(member, file) === undefined),
      );
}

/**
 * The workspace root package is searched across the whole tree. A member that
 * git or the default excludes hide from that listing still counts.
 */
async function listTreeFiles(
  plan: ScanPlan,
  own: ReadonlyMap<string, string[]>,
): Promise<string[]> {
  const isIgnored = ignoreMatcher(plan.ignore);
  const manifests = plan.packages
    .slice(1)
    .map((member) => member.packageJsonPath)
    .filter((file) => !isIgnored(relativePosix(plan.directory, file)));
  const files = [
    ...(await getSourceFiles(plan.directory, plan.ignore)),
    ...[...own.values()].flat(),
    ...manifests,
  ];
  return [...new Set(files.map((file) => path.resolve(file)))];
}

async function collectFiles(plan: ScanPlan): Promise<ScanFiles> {
  const [primary, ...members] = plan.packages;
  const own = new Map<string, string[]>();
  const rootIsScanned = primary.dependencies.length > 0;

  for (const member of members) {
    if (member.dependencies.length > 0 || rootIsScanned) {
      // eslint-disable-next-line no-await-in-loop -- sequential to bound open files
      own.set(member.directory, await listOwnFiles(plan, member.directory));
    }
  }
  if (rootIsScanned) {
    own.set(
      primary.directory,
      plan.isWorkspaceScan
        ? await listTreeFiles(plan, own)
        : await listOwnFiles(plan, primary.directory),
    );
  }

  const root = plan.workspaceRoot;
  const needsShared = (plan.isWorkspaceScan ? members : [primary]).some(
    (member) => member.dependencies.length > 0,
  );
  if (root === undefined || !needsShared) {
    return { own, shared: [] };
  }
  const tree = plan.isWorkspaceScan ? own.get(root) : undefined;
  const rootFiles =
    tree === undefined
      ? await listFiles(plan, root, true)
      : tree.filter((file) => path.dirname(file) === root);
  return {
    own,
    shared: rootFiles.filter(
      (file) => path.basename(file) !== PNPM_WORKSPACE_FILE,
    ),
  };
}

async function sharedAnalysis(
  plan: ScanPlan,
  files: string[],
): Promise<Analysis | undefined> {
  const root = plan.workspaceRoot;
  if (root === undefined) {
    return undefined;
  }
  const packageJsonPath = path.join(root, FILE_PATTERNS.PACKAGE_JSON);
  let context: DependencyContext = { configs: {}, projectRoot: root };
  if (existsSync(packageJsonPath)) {
    try {
      context = await getPackageContext(packageJsonPath, [], files);
    } catch {
      // unreadable root manifest: the root's files are still searched
    }
  }
  return { context, files };
}

/** The passes that judge one package's dependencies, in order. */
async function analysesFor(
  plan: ScanPlan,
  scanned: ScanPackage,
  files: ScanFiles,
  shared: Analysis | undefined,
): Promise<readonly [Analysis, ...Analysis[]]> {
  const own = files.own.get(scanned.directory) ?? [];
  const context: DependencyContext = {
    ...(await getPackageContext(scanned.packageJsonPath, plan.ignore, own)),
    workspacePackages: plan.workspacePackages,
  };
  const root = plan.workspaceRoot;
  if (root === undefined) {
    return [{ context, files: own }];
  }

  // Members' dependencies are usually hoisted to the workspace root.
  if (scanned.directory === root) {
    const manifestDirectories = (name: string): string[] => [
      root,
      ...(plan.declaredBy.get(name) ?? []),
    ];
    return [{ context: { ...context, manifestDirectories }, files: own }];
  }
  const manifestDirectories = (): string[] => [scanned.directory, root];
  const passes: [Analysis, ...Analysis[]] = [
    { context: { ...context, manifestDirectories }, files: own },
  ];
  if (shared !== undefined) {
    passes.push({
      context: {
        ...shared.context,
        cacheScope: `shared:${scanned.directory}`,
        manifestDirectories,
        workspacePackages: plan.workspacePackages,
      },
      files: shared.files,
    });
  }
  return passes;
}

async function judgeDependency(
  dependency: string,
  analyses: readonly [Analysis, ...Analysis[]],
  topLevelDependencies: Set<string>,
): Promise<DependencyInfo> {
  const [first, ...rest] = analyses;
  let info = await getDependencyInfo(
    dependency,
    first.context,
    first.files,
    topLevelDependencies,
  );
  for (const { context, files } of rest) {
    if (info.usedInFiles.length === 0) {
      // eslint-disable-next-line no-await-in-loop -- later passes only when the earlier found no file
      const more = await getDependencyInfo(
        dependency,
        context,
        files,
        topLevelDependencies,
      );
      info = {
        hasSubDependencyUsage:
          info.hasSubDependencyUsage || more.hasSubDependencyUsage,
        requiredByPackages: new Set([
          ...info.requiredByPackages,
          ...more.requiredByPackages,
        ]),
        usedInFiles: more.usedInFiles,
      };
    }
  }
  return info;
}

function markTransitivelyUnused(
  unusedSet: Set<string>,
  dep: string,
  depInfoMap: ReadonlyMap<string, DependencyInfo>,
): boolean {
  if (unusedSet.has(dep)) {
    return false;
  }
  const info = depInfoMap.get(dep);
  if (info === undefined) {
    return false;
  }
  const allRequirersUnused = [...info.requiredByPackages].every((package_) =>
    unusedSet.has(package_),
  );
  if (allRequirersUnused && info.usedInFiles.length === 0) {
    unusedSet.add(dep);
    return true;
  }
  return false;
}

// Accounts for dependencies used only by other unused dependencies.
function finalizeUnusedDependencies(
  initialUnusedDeps: string[],
  depInfoMap: ReadonlyMap<string, DependencyInfo>,
  allDeps: string[],
): string[] {
  const unusedSet = new Set(initialUnusedDeps);
  let changed = true;

  while (changed) {
    changed = false;
    for (const dep of allDeps) {
      if (markTransitivelyUnused(unusedSet, dep, depInfoMap)) {
        changed = true;
      }
    }
  }
  return [...unusedSet];
}

function splitUnused(
  dependencies: string[],
  depInfoMap: ReadonlyMap<string, DependencyInfo>,
  rules: ScanRules,
): { unusedDependencies: string[]; protectedUnused: string[] } {
  const unused = dependencies.filter((dep) => {
    const info = depInfoMap.get(dep);
    return info?.usedInFiles.length === 0 && info.requiredByPackages.size === 0;
  });

  // --safe packages stay installed, so whatever they require stays too.
  const isSafeListed = (dep: string): boolean => rules.safe.includes(dep);
  const all = [
    ...unused.filter((dep) => isSafeListed(dep)),
    ...finalizeUnusedDependencies(
      unused.filter((dep) => !isSafeListed(dep)),
      depInfoMap,
      dependencies.filter((dep) => !isSafeListed(dep)),
    ),
  ];
  all.sort(customSort);

  // Held back: --safe entries always, protected ones unless --aggressive
  const protectedUnused: string[] = [];
  const unusedDependencies: string[] = [];
  for (const dep of all) {
    const isHeldBack =
      isSafeListed(dep) || (isProtectedDependency(dep) && !rules.aggressive);
    (isHeldBack ? protectedUnused : unusedDependencies).push(dep);
  }
  return { protectedUnused, unusedDependencies };
}

export async function scanPackages(
  plan: ScanPlan,
  rules: ScanRules,
  onDependency?: (dependency: string, finished: number) => void,
): Promise<[PackageScan, ...PackageScan[]]> {
  const files = await collectFiles(plan);
  const shared = await sharedAnalysis(plan, files.shared);
  const memberDependencies = [...plan.declaredBy.keys()];
  let finished = 0;

  const scanOne = async (scanned: ScanPackage): Promise<PackageScan> => {
    const depInfoMap = new Map<string, DependencyInfo>();
    if (scanned.dependencies.length > 0) {
      const analyses = await analysesFor(plan, scanned, files, shared);
      // A root dependency can be the peer of a member's, and the reverse.
      const topLevelDependencies = new Set([
        ...scanned.dependencies,
        ...(scanned.directory === plan.workspaceRoot
          ? memberDependencies
          : plan.rootDependencies),
      ]);
      for (const dependency of scanned.dependencies) {
        onDependency?.(dependency, finished);
        depInfoMap.set(
          dependency,
          // eslint-disable-next-line no-await-in-loop -- sequential to preserve progress feedback and respect npm registry rate limits
          await judgeDependency(dependency, analyses, topLevelDependencies),
        );
        finished++;
        // eslint-disable-next-line no-await-in-loop -- intentional yield after each dep to relieve memory pressure between iterations
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    }
    return {
      ...scanned,
      depInfoMap,
      ...splitUnused(scanned.dependencies, depInfoMap, rules),
    };
  };

  const [primary, ...members] = plan.packages;
  const scans: [PackageScan, ...PackageScan[]] = [await scanOne(primary)];
  for (const member of members) {
    // eslint-disable-next-line no-await-in-loop -- one package at a time
    scans.push(await scanOne(member));
  }
  return scans;
}
