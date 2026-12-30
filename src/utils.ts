/* eslint-disable max-lines, unicorn/prevent-abbreviations -- utils.ts is the central dependency-analysis hub; all exported functions are tightly interdependent and tested as a unit via imports from utils.js; splitting creates circular dependencies through getTSConfig/scanForDependency re-exports; filename is a deliberate project convention (tests import from utils.js) */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseExpression } from '@babel/parser';
import type { Node } from '@babel/types';
import chalk from 'chalk';
import { findUp } from 'find-up';
import { isBinaryFileSync } from 'isbinaryfile';
import picomatch from 'picomatch';

import { FILE_PATTERNS, MESSAGES } from './constants.js';
import { globby } from './glob.js';
import {
  commentSpecifiers,
  customSort,
  isConfigFile,
  isDependencyUsedInFile,
  parseConfigFile,
} from './helpers.js';
import type {
  DependencyContext,
  DependencyInfo,
  PackageJson,
  ProgressOptions,
} from './interfaces.js';
import {
  MemoryOptimizer,
  OptimizedCache,
  OptimizedDependencyAnalyzer,
  OptimizedFileReader,
  PerformanceMonitor,
  StringOptimizer,
} from './performance-optimizations.js';

// ---------------------------------------------------------------------------
// Module-level interfaces
// ---------------------------------------------------------------------------

interface TsConfigCompilerOptions {
  types?: string[];
  typeRoots?: string[];
}

export interface TsConfig {
  compilerOptions?: TsConfigCompilerOptions;
}

interface NpmPackageManifest {
  bin?: Record<string, string> | string;
  peerDependencies?: Record<string, unknown>;
}

interface TextFile {
  file: string;
  content: string;
}

interface PluginConvention {
  prefix: string;
  parent: string;
  configPattern?: RegExp;
}

// A parent that loads plugins by name on its own, so declaring one uses it.
interface PluginLoader {
  parent: string;
  /** The parent's own name pattern. */
  pattern: RegExp;
  /** Names the parent skips although the pattern matches them. */
  exclude?: RegExp;
  /** The package.json fields the parent reads. */
  fields: readonly string[];
  /** Whether the project leaves the parent to load by that pattern. */
  isActive?: (sourceFiles: string[]) => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Module-level constants (extracted from function bodies to reduce per-function
// line counts and avoid repeated string literals)
// ---------------------------------------------------------------------------

const STANDARD_PKG_FIELDS = new Set([
  'name',
  'version',
  'description',
  'main',
  'module',
  'browser',
  'exports',
  'bin',
  'man',
  'files',
  'directories',
  'scripts',
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'bundledDependencies',
  'bundleDependencies',
  'engines',
  'os',
  'cpu',
  'private',
  'publishConfig',
  'workspaces',
  'repository',
  'bugs',
  'homepage',
  'license',
  'author',
  'contributors',
  'funding',
  'keywords',
  'type',
  'types',
  'typings',
  'sideEffects',
  'unpkg',
  'jsdelivr',
  'packageManager',
  'devEngines',
  'maintainers',
  'resolutions',
  'overrides',
  'pnpm',
  'volta',
  'typesVersions',
]);

const PLUGIN_CONVENTIONS: readonly PluginConvention[] = [
  { configPattern: /karma\.conf/u, parent: 'karma', prefix: 'karma-' },
  { configPattern: /[Gg]runtfile/u, parent: 'grunt', prefix: 'grunt-' },
  { configPattern: /gulpfile/u, parent: 'gulp', prefix: 'gulp-' },
  { parent: 'eslint', prefix: 'eslint-formatter-' },
  { parent: 'eslint', prefix: 'eslint-plugin-' },
  { parent: 'eslint', prefix: 'eslint-config-' },
  { parent: 'eslint', prefix: 'eslint-import-resolver-' },
];

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;

// Tools configured by a file of their own, which may never name them.
// Globs are relative to the project root.
const TOOL_CONFIG_FILES: ReadonlyMap<string, readonly string[]> = new Map([
  ['all-contributors-cli', ['.all-contributorsrc']],
  ['nps', ['package-scripts.*']],
  ['@changesets/cli', ['.changeset/**']],
  ['simple-git-hooks', ['.simple-git-hooks.*', 'simple-git-hooks.*']],
  ['patch-package', ['patches/**']],
  ['husky', ['.husky/**']],
  ['commitizen', ['.czrc', '.cz.json']],
  ['release-it', ['.release-it.*']],
  ['semantic-release', ['.releaserc*', 'release.config.*']],
  ['lint-staged', ['.lintstagedrc*', 'lint-staged.config.*']],
  ['nx', ['nx.json']],
  ['turbo', ['turbo.json']],
  ['lerna', ['lerna.json']],
  ['size-limit', ['.size-limit.*']],
  ['knip', ['knip.*']],
  ['cspell', ['cspell.*', '.cspell.*']],
  ['markdownlint-cli', ['.markdownlint*']],
  ['markdownlint-cli2', ['.markdownlint*']],
  ['typedoc', ['typedoc.*']],
  ['wrangler', ['wrangler.*']],
  ['vercel', ['vercel.json']],
  ['netlify-cli', ['netlify.toml']],
  ['prisma', ['prisma/schema.prisma']],
  ['@playwright/test', ['playwright.config.*']],
  ['tailwindcss', ['tailwind.config.*']],
  ['stylelint', ['.stylelintrc*', 'stylelint.config.*']],
  ['commitlint', ['.commitlintrc*', 'commitlint.config.*']],
  ['@commitlint/cli', ['.commitlintrc*', 'commitlint.config.*']],
  ['nyc', ['.nycrc*']],
  ['c8', ['.c8rc*']],
  ['mocha', ['.mocharc*']],
  ['nodemon', ['nodemon.json']],
  ['dprint', ['dprint.json']],
  ['@biomejs/biome', ['biome.json*']],
  ['oxlint', ['.oxlintrc.json']],
]);

// ---------------------------------------------------------------------------
// Module-level cache + singleton instances
// ---------------------------------------------------------------------------

const depInfoCache = new OptimizedCache<DependencyInfo>(2000, 300_000);
const performanceMonitor = PerformanceMonitor.getInstance();
const memoryOptimizer = MemoryOptimizer.getInstance();
const fileReader = OptimizedFileReader.getInstance();
const dependencyAnalyzer = OptimizedDependencyAnalyzer.getInstance();

// ---------------------------------------------------------------------------
// Type guard helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Pure utility helpers (must come first — used by functions below)
// ---------------------------------------------------------------------------

function normalizeTypesPackage(typesPackage: string): string {
  const basePackage = typesPackage.replace('@types/', '');
  if (basePackage.includes('__')) {
    return `@${basePackage.replace('__', '/')}`;
  }
  return basePackage.includes('/') ? `@${basePackage}` : basePackage;
}

// Value of a JSONC syntax node. Babel accepts the comments and trailing commas
// that JSON.parse rejects.
function jsonValue(node: Node): unknown {
  if (node.type === 'ObjectExpression') {
    return Object.fromEntries(
      node.properties.flatMap((property) =>
        property.type === 'ObjectProperty' &&
        property.key.type === 'StringLiteral'
          ? [[property.key.value, jsonValue(property.value)]]
          : [],
      ),
    );
  }
  if (node.type === 'ArrayExpression') {
    return node.elements.map((element) =>
      element === null ? null : jsonValue(element),
    );
  }
  if (
    node.type === 'StringLiteral' ||
    node.type === 'NumericLiteral' ||
    node.type === 'BooleanLiteral'
  ) {
    return node.value;
  }
  return null;
}

function parseJsonc(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return jsonValue(parseExpression(content));
  }
}

export async function getTSConfig(
  projectRoot: string,
): Promise<TsConfig | null> {
  try {
    const tsConfigPath = path.join(projectRoot, 'tsconfig.json');
    const content = await readFile(tsConfigPath, 'utf8');
    const parsed = parseJsonc(content);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasTSFiles(files: string[]): boolean {
  return files.some((file) => /\.(?:[cm]?ts|tsx)$/u.test(file));
}

export function scanForDependency(
  config: unknown,
  dependency: string,
): boolean {
  if (config === null || config === undefined) {
    return false;
  }

  if (Array.isArray(config)) {
    return config.some((item) => {
      if (typeof item === 'string') {
        return item.includes(dependency);
      }
      return scanForDependency(item, dependency);
    });
  }

  if (typeof config !== 'object') {
    return false;
  }

  for (const [, value] of Object.entries(config)) {
    if (typeof value === 'string' && value.includes(dependency)) {
      return true;
    }
    if (typeof value === 'object' && scanForDependency(value, dependency)) {
      return true;
    }
  }

  return false;
}

function escapeRegex(text: string): string {
  return text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
}

async function findFileContaining(
  files: string[],
  pattern: RegExp,
): Promise<string | undefined> {
  for (const file of files) {
    const content =
      // eslint-disable-next-line no-await-in-loop -- sequential scan; stops at first match
      await OptimizedFileReader.getInstance().readFile(file);
    if (pattern.test(content)) {
      return file;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Framework detection
// ---------------------------------------------------------------------------

function getFrameworkInfo(context: DependencyContext): {
  name: string;
  corePackage: string;
  devDependencies: string[];
} | null {
  const rawPkgConfig: unknown = context.configs?.[FILE_PATTERNS.PACKAGE_JSON];
  if (!isRecord(rawPkgConfig)) {
    return null;
  }
  const packageJson = rawPkgConfig as PackageJson;

  const deps = packageJson.dependencies ?? {};
  const developmentDeps = packageJson.devDependencies ?? {};
  const allDeps = { ...deps, ...developmentDeps };

  const frameworks = [
    {
      corePackage: '@angular/core',
      devDependencies: [
        '@angular-builders/',
        '@angular-devkit/',
        '@angular/cli',
        '@webcomponents/custom-elements',
      ],
      name: 'angular',
    },
    {
      corePackage: 'react',
      devDependencies: [
        'react-scripts',
        '@testing-library/react',
        'react-app-rewired',
      ],
      name: 'react',
    },
  ];

  for (const framework of frameworks) {
    if (allDeps[framework.corePackage] !== undefined) {
      return framework;
    }
  }

  return null;
}

function isFrameworkDevelopmentDependency(
  dependency: string,
  frameworkInfo: ReturnType<typeof getFrameworkInfo>,
): boolean {
  if (frameworkInfo === null) {
    return false;
  }
  return frameworkInfo.devDependencies.some(
    (prefix) => dependency.startsWith(prefix) || dependency === prefix,
  );
}

// ---------------------------------------------------------------------------
// getDependencyInfo phase helpers
// ---------------------------------------------------------------------------

function createEmptyDependencyInfo(): DependencyInfo {
  return {
    hasSubDependencyUsage: false,
    requiredByPackages: new Set(),
    usedInFiles: [],
  };
}

function isTypesInTsConfig(basePackage: string, tsConfig: TsConfig): boolean {
  const { typeRoots = [], types = [] } = tsConfig.compilerOptions ?? {};
  return (
    types.includes(basePackage) ||
    typeRoots.some((root) => root.includes(basePackage))
  );
}

function checkTypeScriptUsage(sourceFiles: string[]): string[] {
  const found = sourceFiles.find(
    (file) =>
      /^tsconfig.*\.json$/u.test(path.basename(file)) || hasTSFiles([file]),
  );
  return found === undefined ? [] : [`${found} (TypeScript project)`];
}

async function isTypeReferencedInComments(
  basePackage: string,
  file: string,
): Promise<boolean> {
  try {
    const content = await OptimizedFileReader.getInstance().readFile(file);
    return (
      content.includes(basePackage) &&
      commentSpecifiers(content).some(
        (name) => name === basePackage || name.startsWith(`${basePackage}/`),
      )
    );
  } catch {
    return false;
  }
}

async function scanFilesForAtTypes(
  dependency: string,
  basePackage: string,
  sourceFiles: string[],
  context: DependencyContext,
  progressOptions?: ProgressOptions,
): Promise<string[]> {
  const usedFiles: string[] = [];
  let subdepIndex = 0;
  for (const file of sourceFiles) {
    subdepIndex++;
    if (
      (/\.(?:[cm]?ts|tsx)$/u.test(file) &&
        // eslint-disable-next-line no-await-in-loop -- sequential: each file scanned for @types usage; short-circuits before the base-package check
        ((await isDependencyUsedInFile(dependency, file, context)) ||
          // eslint-disable-next-line no-await-in-loop -- sequential: only reached when the dependency check above was false
          (await isDependencyUsedInFile(basePackage, file, context)))) ||
      (/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) &&
        // eslint-disable-next-line no-await-in-loop -- sequential: JSDoc type references
        (await isTypeReferencedInComments(basePackage, file)))
    ) {
      usedFiles.push(file);
    }
    progressOptions?.onProgress?.(file, subdepIndex);
    // eslint-disable-next-line no-await-in-loop -- intentional yield for memory pressure relief
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  return usedFiles;
}

async function handleAtTypesDetection(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
  topLevelDependencies: Set<string>,
  progressOptions?: ProgressOptions,
): Promise<DependencyInfo> {
  const info = createEmptyDependencyInfo();
  const basePackage = normalizeTypesPackage(dependency);
  // getTSConfig is called unconditionally, before any early return, so its
  // read is always consumed in call order (matters for test mock queues).
  const tsConfig = await getTSConfig(context.projectRoot);

  if (basePackage === 'node' && checkTypeScriptUsage(sourceFiles).length > 0) {
    info.requiredByPackages.add('typescript');
    return info;
  }

  if (topLevelDependencies.has(basePackage)) {
    info.requiredByPackages.add(basePackage);
  }

  info.usedInFiles = await scanFilesForAtTypes(
    dependency,
    basePackage,
    sourceFiles,
    context,
    progressOptions,
  );

  if (
    tsConfig !== null &&
    hasTSFiles(sourceFiles) &&
    isTypesInTsConfig(basePackage, tsConfig)
  ) {
    info.requiredByPackages.add('typescript');
  }

  return info;
}

// Configs also name packages as object keys ({ plugins: { autoprefixer: {} } }).
function hasConfigKey(value: unknown, dependency: string): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasConfigKey(item, dependency));
  }
  return (
    isRecord(value) &&
    Object.entries(value).some(
      ([key, nested]) =>
        key === dependency ||
        key.startsWith(`${dependency}/`) ||
        hasConfigKey(nested, dependency),
    )
  );
}

function checkPackageJsonConfigFields(
  dependency: string,
  packageJsonConfig: Record<string, unknown>,
  projectRoot: string,
): string[] {
  // Any non-standard top-level key can be a tool's configuration.
  const foundInConfig = Object.entries(packageJsonConfig).some(
    ([field, value]) =>
      !STANDARD_PKG_FIELDS.has(field) &&
      (field === dependency ||
        (typeof value === 'string'
          ? value.includes(dependency)
          : scanForDependency(value, dependency)) ||
        hasConfigKey(value, dependency)),
  );

  if (foundInConfig) {
    return [
      `${path.join(projectRoot, FILE_PATTERNS.PACKAGE_JSON)} (config fields)`,
    ];
  }
  return [];
}

function checkScriptsForDependency(
  dependency: string,
  scripts: Record<string, string>,
  projectRoot: string,
): string[] {
  const scriptValues = Object.values(scripts);
  const foundInScripts = scriptValues.some(
    (script) => typeof script === 'string' && script.includes(dependency),
  );
  if (foundInScripts) {
    return [`${path.join(projectRoot, FILE_PATTERNS.PACKAGE_JSON)} (scripts)`];
  }
  return [];
}

async function findBinInSourceFiles(
  binNames: string[],
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string | undefined> {
  for (const bin of binNames) {
    // eslint-disable-next-line no-await-in-loop -- sequential: checking each binary name
    const binUsedFiles = await dependencyAnalyzer.processFilesInBatches(
      sourceFiles,
      bin,
      context,
      undefined,
      true,
    );
    if (binUsedFiles.length > 0) {
      return binUsedFiles[0];
    }
  }
  return undefined;
}

function extractBinNames(
  dependency: string,
  depPackage: NpmPackageManifest,
): string[] {
  if (typeof depPackage.bin === 'string') {
    const baseName = dependency.startsWith('@')
      ? dependency.split('/')[1]
      : dependency;
    return baseName !== undefined && baseName !== '' ? [baseName] : [];
  }
  if (depPackage.bin !== undefined && typeof depPackage.bin === 'object') {
    return Object.keys(depPackage.bin);
  }
  return [];
}

// The manifest of a package, from the first node_modules that has it or else
// from the workspace itself.
async function readInstalledManifest(
  dependency: string,
  context: DependencyContext,
): Promise<{ file: string; manifest: NpmPackageManifest } | undefined> {
  const directories = context.manifestDirectories?.(dependency) ?? [
    context.projectRoot,
  ];
  const candidates = directories.map((directory) =>
    path.join(directory, FILE_PATTERNS.NODE_MODULES, dependency),
  );
  const workspacePackage = context.workspacePackages?.get(dependency);
  if (workspacePackage !== undefined) {
    candidates.push(workspacePackage);
  }
  for (const candidate of candidates) {
    const file = path.join(candidate, FILE_PATTERNS.PACKAGE_JSON);
    try {
      // eslint-disable-next-line no-await-in-loop -- the first readable manifest wins
      const manifest: unknown = JSON.parse(await readFile(file, 'utf8'));
      return isRecord(manifest) ? { file, manifest } : undefined;
    } catch {
      // not installed here
    }
  }
  return undefined;
}

// Likely command names of a package whose manifest is unavailable.
function guessCommandNames(dependency: string): string[] {
  const [first = '', second] = dependency.split('/');
  const name = second ?? first;
  const guesses = [name, name.replace(/-cli$/u, '')];
  if (second === 'cli') {
    guesses.push(first.replace(/^@/u, ''));
  }
  return guesses;
}

// Whole command words only: a guessed name such as "remark" must not match
// "remark-lint".
function scriptsRunCommand(
  commands: string[],
  scripts: Record<string, string>,
): boolean {
  return Object.values(scripts).some(
    (script) =>
      typeof script === 'string' &&
      script
        .split(/[\s"&'();<=>`|]+/u)
        .some((word) =>
          commands.includes(
            word.slice(word.lastIndexOf('/') + 1).replace(/@.*$/u, ''),
          ),
        ),
  );
}

async function checkBinaryCliUsage(
  dependency: string,
  scripts: Record<string, string>,
  projectRoot: string,
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string[]> {
  const scriptsMatch = [
    `${path.join(projectRoot, FILE_PATTERNS.PACKAGE_JSON)} (scripts:bin)`,
  ];
  const installed = await readInstalledManifest(dependency, context);
  const depPackage = installed?.manifest;

  // Not installed: only the scripts are checked against the guessed names.
  if (depPackage === undefined) {
    return scriptsRunCommand(guessCommandNames(dependency), scripts)
      ? scriptsMatch
      : [];
  }

  const binNames = extractBinNames(dependency, depPackage);
  if (binNames.length === 0) {
    return [];
  }

  const foundBin = binNames.some((bin) =>
    Object.values(scripts).some(
      (script) => typeof script === 'string' && script.includes(bin),
    ),
  );
  if (foundBin) {
    return scriptsMatch;
  }

  try {
    const firstBinFile = await findBinInSourceFiles(
      binNames,
      sourceFiles,
      context,
    );
    return firstBinFile === undefined ? [] : [`${firstBinFile} (bin)`];
  } catch {
    return [];
  }
}

function checkToolConfigFiles(
  dependency: string,
  sourceFiles: string[],
  projectRoot: string,
): string[] {
  // By convention a tool's config carries its name, wherever it is kept.
  const name = dependency.split('/').pop() ?? dependency;
  const globs = [
    `**/{,.}${name}.config.*`,
    `**/.${name}rc{,.*}`,
    ...(TOOL_CONFIG_FILES.get(dependency) ?? []),
  ];
  const isToolConfig = picomatch(globs, { dot: true });
  const found = sourceFiles.find((file) =>
    isToolConfig(path.relative(projectRoot, file).split(path.sep).join('/')),
  );
  return found === undefined ? [] : [`${found} (tool config file)`];
}

async function readVitestConfig(file: string): Promise<TextFile | undefined> {
  const base = path.basename(file);
  const namedAsConfig =
    base.startsWith('vitest.') || base.startsWith('vite.config.');
  if (!namedAsConfig && !/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(base)) {
    return undefined;
  }
  try {
    const content = await OptimizedFileReader.getInstance().readFile(file);
    return namedAsConfig || /["']vitest\/config["']/u.test(content)
      ? { content, file }
      : undefined;
  } catch {
    return undefined;
  }
}

async function findVitestConfigs(sourceFiles: string[]): Promise<TextFile[]> {
  const configs: TextFile[] = [];
  for (const file of sourceFiles) {
    // eslint-disable-next-line no-await-in-loop -- sequential reads served by the shared file cache
    const config = await readVitestConfig(file);
    if (config !== undefined) {
      configs.push(config);
    }
  }
  return configs;
}

function checkVitestCoverageProvider(
  providerName: string,
  vitestConfigs: TextFile[],
): string[] {
  // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled provider name (package name slice)
  const providerRegex = new RegExp(
    `provider\\s*:\\s*['"\`]${providerName}['"\`]`,
    'u',
  );
  const found = vitestConfigs.find(({ content }) =>
    providerRegex.test(content),
  );
  return found === undefined
    ? []
    : [`${found.file} (vitest coverage provider)`];
}

function scriptsMatching(
  pattern: RegExp,
  context: DependencyContext,
): string[] {
  const found = Object.values(context.scripts ?? {}).some(
    (script) => typeof script === 'string' && pattern.test(script),
  );
  return found
    ? [
        `${path.join(context.projectRoot, FILE_PATTERNS.PACKAGE_JSON)} (scripts)`,
      ]
    : [];
}

async function checkJestEnvironmentProvider(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
): Promise<string[]> {
  const environmentName = dependency.slice('jest-environment-'.length);
  // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled env name (package name slice)
  const environmentRegex = new RegExp(
    `testEnvironment\\s*:\\s*['"\`]${environmentName}['"\`]`,
    'u',
  );

  const rawPkgConfig: unknown = context.configs?.[FILE_PATTERNS.PACKAGE_JSON];
  const jestConfig = isRecord(rawPkgConfig) ? rawPkgConfig.jest : undefined;
  const testEnvValue = isRecord(jestConfig)
    ? jestConfig.testEnvironment
    : undefined;
  const packageTestEnvironment =
    typeof testEnvValue === 'string' ? testEnvValue : '';

  if (packageTestEnvironment.toLowerCase() === environmentName.toLowerCase()) {
    return [
      `${path.join(context.projectRoot, FILE_PATTERNS.PACKAGE_JSON)} (jest testEnvironment)`,
    ];
  }

  const jestConfigFiles = sourceFiles.filter((f) => {
    const base = path.basename(f);
    return base.startsWith('jest.config') || base.startsWith('.jest');
  });

  for (const configFile of jestConfigFiles) {
    const content =
      // eslint-disable-next-line no-await-in-loop -- sequential scan; stops at first match
      await OptimizedFileReader.getInstance().readFile(configFile);
    if (environmentRegex.test(content)) {
      return [`${configFile} (jest testEnvironment)`];
    }
  }

  const name = escapeRegex(environmentName);
  // eslint-disable-next-line security/detect-non-literal-regexp -- escaped package name slice
  const flag = new RegExp(String.raw`--env(?:=|\s+)["']?${name}(?![\w-])`, 'u');
  const inScripts = scriptsMatching(flag, context);
  if (inScripts.length > 0) {
    return inScripts;
  }

  // eslint-disable-next-line security/detect-non-literal-regexp -- escaped package name slice
  const pragma = new RegExp(
    String.raw`@jest-environment\s+${name}(?![\w-])`,
    'u',
  );
  const testFile = await findFileContaining(
    sourceFiles.filter((f) => /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(f)),
    pragma,
  );
  return testFile === undefined ? [] : [`${testFile} (jest environment)`];
}

async function findInConfigFiles(
  shortName: string,
  configFiles: string[],
  parentTool: string,
): Promise<string | undefined> {
  for (const configFile of configFiles) {
    const content =
      // eslint-disable-next-line no-await-in-loop -- sequential scan; stops at first match
      await OptimizedFileReader.getInstance().readFile(configFile);
    if (content.toLowerCase().includes(shortName.toLowerCase())) {
      return `${configFile} (${parentTool} plugin)`;
    }
  }
  return undefined;
}

async function readFilesNamed(
  sourceFiles: string[],
  name: RegExp,
): Promise<string[]> {
  return Promise.all(
    sourceFiles
      .filter((file) => name.test(path.basename(file)))
      .map((file) => OptimizedFileReader.getInstance().readFile(file)),
  );
}

// A config that sets "plugins" replaces karma's default of ['karma-*'].
async function karmaKeepsDefaultPlugins(
  sourceFiles: string[],
): Promise<boolean> {
  const configs = await readFilesNamed(sourceFiles, /karma\.conf/u);
  return (
    configs.length > 0 &&
    configs.every((content) => !/\bplugins\b/u.test(content))
  );
}

// load-grunt-tasks does nothing until called, and its options change what it loads.
async function gruntfileLoadsAllTasks(sourceFiles: string[]): Promise<boolean> {
  const gruntfiles = await readFilesNamed(sourceFiles, /[Gg]runtfile/u);
  return gruntfiles.some((content) =>
    /load-grunt-tasks['"]\s*\)\s*\(\s*grunt\s*\)/u.test(content),
  );
}

const PLUGIN_LOADERS: readonly PluginLoader[] = [
  {
    fields: ['dependencies', 'devDependencies', 'optionalDependencies'],
    parent: 'size-limit',
    pattern: /^(?:@size-limit\/|size-limit-)/u,
  },
  {
    exclude: /^hexo-theme-|^@[^/]+\/hexo-theme-|^@types\//u,
    fields: ['dependencies', 'devDependencies'],
    parent: 'hexo',
    pattern: /^hexo-|^@[^/]+\/hexo-/u,
  },
  {
    fields: ['dependencies', 'devDependencies'],
    parent: '@vue/cli-service',
    pattern: /^(?:@vue\/|vue-|@[\w-]+(?:\.)?[\w-]+\/vue-)cli-plugin-/u,
  },
  {
    exclude: /^karma-cli$/u,
    fields: DEPENDENCY_FIELDS,
    isActive: karmaKeepsDefaultPlugins,
    parent: 'karma',
    pattern: /^karma-/u,
  },
  {
    exclude: /^grunt-cli$/u,
    fields: DEPENDENCY_FIELDS,
    isActive: gruntfileLoadsAllTasks,
    parent: 'load-grunt-tasks',
    pattern: /^grunt-|^@[^/]+\/grunt-/u,
  },
  // Both load sharp for image optimization without the project naming it.
  { fields: DEPENDENCY_FIELDS, parent: 'astro', pattern: /^sharp$/u },
  { fields: DEPENDENCY_FIELDS, parent: 'next', pattern: /^sharp$/u },
];

function declaresIn(
  manifest: unknown,
  fields: readonly string[],
  dependency: string,
): boolean {
  return (
    isRecord(manifest) &&
    fields.some((field) => {
      // eslint-disable-next-line security/detect-object-injection -- field is a compile-time dependency field name
      const declared = manifest[field];
      return isRecord(declared) && Object.hasOwn(declared, dependency);
    })
  );
}

// The parent must be declared by the context's package: the plugin's own, or the
// workspace root in the root's pass. The plugin's fields are its own package's.
async function checkAutoLoadedPlugin(
  dependency: string,
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string | undefined> {
  const parentManifest: unknown = context.configs?.[FILE_PATTERNS.PACKAGE_JSON];
  const loader = PLUGIN_LOADERS.find(
    ({ exclude, parent, pattern }) =>
      pattern.test(dependency) &&
      exclude?.test(dependency) !== true &&
      declaresIn(parentManifest, DEPENDENCY_FIELDS, parent),
  );
  if (loader === undefined) {
    return undefined;
  }
  const directory =
    context.manifestDirectories?.(dependency)[0] ?? context.projectRoot;
  const file = path.join(directory, FILE_PATTERNS.PACKAGE_JSON);
  const manifest: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (
    !declaresIn(manifest, loader.fields, dependency) ||
    (await loader.isActive?.(sourceFiles)) === false
  ) {
    return undefined;
  }
  return `${file} (${loader.parent} plugin:auto-loaded)`;
}

async function readEslintConfigs(
  sourceFiles: string[],
  context: DependencyContext,
): Promise<TextFile[]> {
  const configs: TextFile[] = [];
  const rawPkgConfig: unknown = context.configs?.[FILE_PATTERNS.PACKAGE_JSON];
  if (isRecord(rawPkgConfig) && rawPkgConfig.eslintConfig !== undefined) {
    configs.push({
      content: JSON.stringify(rawPkgConfig.eslintConfig),
      file: path.join(context.projectRoot, FILE_PATTERNS.PACKAGE_JSON),
    });
  }
  // A shared config (eslint-config-x, @scope/eslint-plugin) can keep its rules in any file.
  const isSharedConfig =
    isRecord(rawPkgConfig) &&
    typeof rawPkgConfig.name === 'string' &&
    rawPkgConfig.name.includes('eslint');
  const configFiles = sourceFiles.filter((f) => {
    const base = path.basename(f);
    return (
      base.startsWith('eslint.config') ||
      base.startsWith('.eslintrc') ||
      (isSharedConfig && /\.(?:[cm]?[jt]s|json|ya?ml)$/u.test(base))
    );
  });
  for (const file of configFiles) {
    const content =
      // eslint-disable-next-line no-await-in-loop -- sequential reads of a small set of files
      await OptimizedFileReader.getInstance().readFile(file);
    configs.push({ content, file });
  }
  return configs;
}

// Short names such as "import" are also JavaScript words, so only the forms
// ESLint configs use to name a plugin, config or formatter count.
function namesEslintPackage(config: TextFile, shortName: string): boolean {
  const name = escapeRegex(shortName);
  const forms = [`plugin:${name}[/"'\`]`, `(["'\`])${name}(?:\\1|/)`];
  const base = path.basename(config.file);
  if (base === '.eslintrc' || /\.ya?ml$/u.test(base)) {
    const end = String.raw`(?=$|[\s,\]/#])`;
    forms.push(
      String.raw`^\s*-\s+${name}${end}`,
      String.raw`\bextends:\s*${name}${end}`,
      String.raw`\b(?:extends|plugins):\s*\[(?:[^\]]*,)?\s*${name}${end}`,
      String.raw`^\s*${name}/[^\s:]*\s*:`,
    );
  }
  return forms.some((form) =>
    // eslint-disable-next-line security/detect-non-literal-regexp -- built from an escaped package name slice
    new RegExp(form, 'mu').test(config.content),
  );
}

async function findEslintNameUsage(
  prefix: string,
  shortName: string,
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string | undefined> {
  const name = escapeRegex(shortName);
  // eslint-disable-next-line security/detect-non-literal-regexp -- escaped package name slice
  const inScript = new RegExp(
    prefix === 'eslint-formatter-'
      ? String.raw`(?:^|\s)(?:-f|--format)(?:=|\s+)["']?${name}(?![\w-])`
      : String.raw`(?<![\w-])${name}(?![\w-])`,
    'iu',
  );
  if (scriptsMatching(inScript, context).length > 0) {
    return `${path.join(context.projectRoot, FILE_PATTERNS.PACKAGE_JSON)} (eslint plugin:scripts)`;
  }
  const configs = await readEslintConfigs(sourceFiles, context);
  const found = configs.find((config) => namesEslintPackage(config, shortName));
  return found === undefined
    ? undefined
    : `${found.file} (eslint plugin:${shortName})`;
}

// "@scope/eslint-plugin" is configured as "@scope", and
// "@scope/eslint-plugin-name" as "@scope/name".
async function checkScopedEslintPlugin(
  dependency: string,
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string[]> {
  const [scope = '', packageName = ''] = dependency.split('/');
  const isPlugin =
    packageName === 'eslint-plugin' || packageName.startsWith('eslint-plugin-');
  if (!scope.startsWith('@') || !isPlugin) {
    return [];
  }
  const name = packageName.slice('eslint-plugin-'.length);
  const shortName = name === '' ? scope : `${scope}/${name}`;
  const needles = [
    `plugin:${shortName}/`,
    `'${shortName}'`,
    `"${shortName}"`,
    `\`${shortName}\``,
  ];
  const configs = await readEslintConfigs(sourceFiles, context);
  const found = configs.find(({ content }) =>
    needles.some((needle) => content.includes(needle)),
  );
  return found === undefined ? [] : [`${found.file} (eslint plugin)`];
}

async function findEslintImportResolverInConfigs(
  resolverName: string,
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string | undefined> {
  const configs = await readEslintConfigs(sourceFiles, context);
  const found = configs.find(
    ({ content }) =>
      content.includes(`'${resolverName}'`) ||
      content.includes(`"${resolverName}"`) ||
      content.includes(`${resolverName}:`),
  );
  return found === undefined
    ? undefined
    : `${found.file} (eslint import resolver)`;
}

async function checkSinglePluginConvention(
  conv: PluginConvention,
  dependency: string,
  topLevelDependencies: Set<string>,
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string | undefined> {
  if (
    !dependency.startsWith(conv.prefix) ||
    !topLevelDependencies.has(conv.parent)
  ) {
    return undefined;
  }
  const { configPattern, parent, prefix } = conv;
  const shortName = dependency.slice(prefix.length);

  if (parent === 'eslint' && prefix !== 'eslint-import-resolver-') {
    return findEslintNameUsage(prefix, shortName, sourceFiles, context);
  }

  if (configPattern !== undefined) {
    const configFiles = sourceFiles.filter((f) =>
      configPattern.test(path.basename(f)),
    );
    const found = await findInConfigFiles(shortName, configFiles, parent);
    if (found !== undefined) {
      return found;
    }
  }

  if (context.scripts !== undefined) {
    const scriptValues = Object.values(context.scripts);
    const foundInScripts = scriptValues.some(
      (s) =>
        typeof s === 'string' &&
        s.toLowerCase().includes(shortName.toLowerCase()),
    );
    if (foundInScripts) {
      return `${path.join(context.projectRoot, FILE_PATTERNS.PACKAGE_JSON)} (${parent} plugin:scripts)`;
    }
  }

  const shortUsedFiles = await dependencyAnalyzer.processFilesInBatches(
    sourceFiles,
    shortName,
    context,
    undefined,
    true,
  );
  if (shortUsedFiles.length > 0) {
    return `${shortUsedFiles[0]} (${parent} plugin:source)`;
  }

  if (prefix === 'eslint-import-resolver-') {
    return findEslintImportResolverInConfigs(shortName, sourceFiles, context);
  }

  return undefined;
}

async function checkFrameworkPluginConventions(
  dependency: string,
  topLevelDependencies: Set<string>,
  sourceFiles: string[],
  context: DependencyContext,
): Promise<string[]> {
  const autoLoaded = await checkAutoLoadedPlugin(
    dependency,
    sourceFiles,
    context,
  );
  if (autoLoaded !== undefined) {
    return [autoLoaded];
  }
  for (const conv of PLUGIN_CONVENTIONS) {
    // eslint-disable-next-line no-await-in-loop -- sequential: early-exit on first match
    const result = await checkSinglePluginConvention(
      conv,
      dependency,
      topLevelDependencies,
      sourceFiles,
      context,
    );
    if (result !== undefined) {
      return [result];
    }
  }
  return [];
}

async function checkPeerDependencyRequirement(
  dependency: string,
  topLevelDependencies: Set<string>,
  context: DependencyContext,
): Promise<string[]> {
  const otherDeps = [...topLevelDependencies].filter((d) => d !== dependency);
  for (const otherDep of otherDeps) {
    // eslint-disable-next-line no-await-in-loop -- sequential peer dep check; early exit on first match
    const installed = await readInstalledManifest(otherDep, context);
    const peers = installed?.manifest.peerDependencies;
    if (installed !== undefined && peers !== undefined && dependency in peers) {
      return [`${installed.file} (required peer)`];
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Detection pipeline wrappers (reduce getDependencyInfo complexity)
// ---------------------------------------------------------------------------

function getConfigFieldsUsage(
  dependency: string,
  context: DependencyContext,
): string[] {
  const rawPkgConfig: unknown = context.configs?.[FILE_PATTERNS.PACKAGE_JSON];
  if (!isRecord(rawPkgConfig)) {
    return [];
  }
  return checkPackageJsonConfigFields(
    dependency,
    rawPkgConfig,
    context.projectRoot,
  );
}

function getScriptUsage(
  dependency: string,
  context: DependencyContext,
): string[] {
  if (context.scripts === undefined) {
    return [];
  }
  return checkScriptsForDependency(
    dependency,
    context.scripts,
    context.projectRoot,
  );
}

// v8 is vitest's default coverage provider, so it can be in use unnamed.
async function checkDefaultCoverageProvider(
  vitestConfigs: TextFile[],
  context: DependencyContext,
  sourceFiles: string[],
): Promise<string[]> {
  // "provider" also names browser providers, so look for coverage ones only.
  const otherProvider = /provider\s*:\s*["'`](?:custom|istanbul)["'`]/u;
  if (vitestConfigs.some(({ content }) => otherProvider.test(content))) {
    return [];
  }
  const mention = vitestConfigs.find(({ content }) =>
    content.includes('coverage'),
  );
  if (mention !== undefined) {
    return [`${mention.file} (vitest default coverage provider)`];
  }
  const inScripts = scriptsMatching(/coverage/u, context);
  if (inScripts.length > 0) {
    return inScripts;
  }
  // Coverage is often switched on by the CI workflow alone.
  const pipeline = await findFileContaining(
    sourceFiles.filter((file) => /\.(?:sh|ya?ml)$/u.test(file)),
    /\s--coverage\b/u,
  );
  return pipeline === undefined ? [] : [`${pipeline} (vitest --coverage)`];
}

async function checkVitestUiUsage(
  context: DependencyContext,
  sourceFiles: string[],
): Promise<string[]> {
  const inScripts = scriptsMatching(/--ui\b/u, context);
  if (inScripts.length > 0) {
    return inScripts;
  }
  const vitestConfigs = await findVitestConfigs(sourceFiles);
  const found = vitestConfigs.find(({ content }) =>
    /\bui["']?\s*:/u.test(content),
  );
  return found === undefined ? [] : [`${found.file} (vitest ui)`];
}

async function checkVitestUsage(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
  topLevelDependencies: Set<string>,
): Promise<string[]> {
  if (dependency === '@vitest/ui') {
    return topLevelDependencies.has('vitest')
      ? checkVitestUiUsage(context, sourceFiles)
      : [];
  }
  if (!dependency.startsWith('@vitest/coverage-')) {
    return [];
  }
  const vitestConfigs = await findVitestConfigs(sourceFiles);
  const providerName = dependency.slice('@vitest/coverage-'.length);
  const explicit = checkVitestCoverageProvider(providerName, vitestConfigs);
  if (explicit.length > 0) {
    return explicit;
  }
  return providerName === 'v8' && topLevelDependencies.has('vitest')
    ? checkDefaultCoverageProvider(vitestConfigs, context, sourceFiles)
    : [];
}

async function checkJestUsage(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
): Promise<string[]> {
  if (!dependency.startsWith('jest-environment-')) {
    return [];
  }
  return checkJestEnvironmentProvider(dependency, context, sourceFiles);
}

// An "extends" target as tsc would find it, or undefined when unreadable.
async function readExtendedConfig(
  specifier: string,
  fromDirectory: string,
): Promise<{ file: string; content: string } | undefined> {
  const bases: string[] = [];
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    bases.push(path.resolve(fromDirectory, specifier));
  } else {
    let directory = fromDirectory;
    while (path.dirname(directory) !== directory) {
      bases.push(path.join(directory, 'node_modules', specifier));
      directory = path.dirname(directory);
    }
  }
  const candidates = bases.flatMap((base) => [
    base,
    `${base}.json`,
    path.join(base, 'tsconfig.json'),
  ]);
  for (const file of candidates) {
    try {
      // eslint-disable-next-line no-await-in-loop -- first readable candidate wins
      return { content: await readFile(file, 'utf8'), file };
    } catch {
      // try the next one
    }
  }
  return undefined;
}

// True when the config turns importHelpers on, or extends one that cannot be
// read and so might.
async function mayImportHelpers(
  file: string,
  content: string,
  seen: Set<string>,
): Promise<boolean> {
  if (seen.has(file)) {
    return false;
  }
  seen.add(file);
  let config: unknown;
  try {
    config = parseJsonc(content);
  } catch {
    return false;
  }
  if (!isRecord(config)) {
    return false;
  }
  const options = config.compilerOptions;
  if (isRecord(options) && typeof options.importHelpers === 'boolean') {
    return options.importHelpers;
  }
  const parents: unknown[] = [config.extends].flat();
  for (const parent of parents) {
    if (typeof parent === 'string') {
      // eslint-disable-next-line no-await-in-loop -- sequential with early exit
      const base = await readExtendedConfig(parent, path.dirname(file));
      if (
        base === undefined ||
        // eslint-disable-next-line no-await-in-loop -- sequential with early exit
        (await mayImportHelpers(base.file, base.content, seen))
      ) {
        return true;
      }
    }
  }
  return false;
}

async function checkTslibUsage(sourceFiles: string[]): Promise<string[]> {
  const tsConfigs = sourceFiles.filter((file) =>
    /^tsconfig.*\.json$/u.test(path.basename(file)),
  );
  for (const file of tsConfigs) {
    // eslint-disable-next-line no-await-in-loop -- sequential with early exit
    const content = await OptimizedFileReader.getInstance().readFile(file);
    // eslint-disable-next-line no-await-in-loop -- sequential with early exit
    if (await mayImportHelpers(file, content, new Set())) {
      return [`${file} (importHelpers)`];
    }
  }
  return [];
}

// conventional-changelog-X is loaded by naming its preset X.
async function checkChangelogPreset(
  preset: string,
  context: DependencyContext,
  sourceFiles: string[],
): Promise<string[]> {
  const name = escapeRegex(preset);
  // eslint-disable-next-line security/detect-non-literal-regexp -- escaped package name slice
  const command = new RegExp(
    String.raw`conventional-changelog\b[^&|;]*?\s(?:-p\s*|--preset(?:=|\s+))["']?${name}(?![\w-])`,
    'u',
  );
  // eslint-disable-next-line security/detect-non-literal-regexp -- escaped package name slice
  const setting = new RegExp(
    `\\bpreset["']?\\s*:\\s*["'\`]?${name}(?![\\w-])`,
    'u',
  );
  const [rootScript] = scriptsMatching(command, context);
  if (rootScript !== undefined) {
    return [rootScript];
  }
  const rootConfig = context.configs?.[FILE_PATTERNS.PACKAGE_JSON] as unknown;
  if (setting.test(JSON.stringify(rootConfig ?? {}))) {
    return [path.join(context.projectRoot, FILE_PATTERNS.PACKAGE_JSON)];
  }
  for (const file of sourceFiles) {
    const isManifest = path.basename(file) === FILE_PATTERNS.PACKAGE_JSON;
    if (isManifest || isConfigFile(file) || /\.(?:json|ya?ml)$/u.test(file)) {
      // eslint-disable-next-line no-await-in-loop -- sequential scan; stops at first match
      const content = await OptimizedFileReader.getInstance().readFile(file);
      if (setting.test(content) || (isManifest && command.test(content))) {
        return [`${file} (changelog preset)`];
      }
    }
  }
  return [];
}

// Icon sets are named by their icons: "~icons/logos/vue", "i-logos-vue" or
// "logos:vue".
async function checkIconSet(
  iconSet: string,
  sourceFiles: string[],
): Promise<string[]> {
  const name = escapeRegex(iconSet);
  // eslint-disable-next-line security/detect-non-literal-regexp -- escaped package name slice
  const icon = new RegExp(
    String.raw`(?:~|virtual:)icons/${name}/|\bi-${name}[-:]|["'\x60]${name}:[a-z\d]`,
    'u',
  );
  const file = await findFileContaining(sourceFiles, icon);
  return file === undefined ? [] : [`${file} (icon)`];
}

// Nuxt runs vue-tsc for "nuxt typecheck" and for "typeCheck" in its config.
async function checkNuxtTypeCheck(
  context: DependencyContext,
  sourceFiles: string[],
): Promise<string[]> {
  const inScripts = scriptsMatching(
    /\bnux[it](?:\s|@\S*\s)\s*typecheck\b/u,
    context,
  );
  if (inScripts.length > 0) {
    return inScripts;
  }
  const file = await findFileContaining(
    sourceFiles.filter((name) =>
      path.basename(name).startsWith('nuxt.config.'),
    ),
    /\btypeCheck["']?\s*:\s*(?:true\b|["'`](?:build|dev)["'`])/u,
  );
  return file === undefined ? [] : [`${file} (nuxt typeCheck)`];
}

// Packages a build or release tool loads on its own
async function checkImplicitUsage(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
): Promise<string[]> {
  if (dependency === 'typescript') {
    return checkTypeScriptUsage(sourceFiles);
  }
  if (dependency === 'tslib') {
    return checkTslibUsage(sourceFiles);
  }
  if (dependency === '@astrojs/check') {
    return scriptsMatching(/\bastro\s+check\b/u, context);
  }
  if (dependency === 'vue-tsc') {
    return checkNuxtTypeCheck(context, sourceFiles);
  }
  const iconSets = '@iconify-json/';
  if (dependency.startsWith(iconSets)) {
    return checkIconSet(dependency.slice(iconSets.length), sourceFiles);
  }
  const changelog = 'conventional-changelog-';
  return dependency.startsWith(changelog)
    ? checkChangelogPreset(
        dependency.slice(changelog.length),
        context,
        sourceFiles,
      )
    : [];
}

// Tools that run without being imported or named
async function checkToolUsage(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
  topLevelDependencies: Set<string>,
): Promise<string[]> {
  const configFiles = checkToolConfigFiles(
    dependency,
    sourceFiles,
    context.projectRoot,
  );
  if (configFiles.length > 0) {
    return configFiles;
  }

  const implicitFiles = await checkImplicitUsage(
    dependency,
    context,
    sourceFiles,
  );
  if (implicitFiles.length > 0) {
    return implicitFiles;
  }

  const eslintPluginFiles = await checkScopedEslintPlugin(
    dependency,
    sourceFiles,
    context,
  );
  if (eslintPluginFiles.length > 0) {
    return eslintPluginFiles;
  }

  return checkVitestUsage(
    dependency,
    context,
    sourceFiles,
    topLevelDependencies,
  );
}

async function detectDependencyUsage(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
  topLevelDependencies: Set<string>,
  progressOptions?: ProgressOptions,
): Promise<string[]> {
  const mainFiles = await dependencyAnalyzer.processFilesInBatches(
    sourceFiles,
    dependency,
    context,
    (processed, total) => {
      progressOptions?.onProgress?.(
        sourceFiles[processed - 1],
        processed,
        total,
      );
    },
  );
  if (mainFiles.length > 0) {
    return mainFiles;
  }

  const configFiles = getConfigFieldsUsage(dependency, context);
  if (configFiles.length > 0) {
    return configFiles;
  }

  const scriptFiles = getScriptUsage(dependency, context);
  if (scriptFiles.length > 0) {
    return scriptFiles;
  }

  const scripts = context.scripts ?? {};
  const binFiles = await checkBinaryCliUsage(
    dependency,
    scripts,
    context.projectRoot,
    sourceFiles,
    context,
  );
  if (binFiles.length > 0) {
    return binFiles;
  }

  const toolFiles = await checkToolUsage(
    dependency,
    context,
    sourceFiles,
    topLevelDependencies,
  );
  if (toolFiles.length > 0) {
    return toolFiles;
  }

  const jestFiles = await checkJestUsage(dependency, context, sourceFiles);
  if (jestFiles.length > 0) {
    return jestFiles;
  }

  const pluginFiles = await checkFrameworkPluginConventions(
    dependency,
    topLevelDependencies,
    sourceFiles,
    context,
  );
  if (pluginFiles.length > 0) {
    return pluginFiles;
  }

  return checkPeerDependencyRequirement(
    dependency,
    topLevelDependencies,
    context,
  );
}

async function checkSubdepsUsage(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
  info: DependencyInfo,
  totalSubdeps: number,
  progressOptions?: ProgressOptions,
): Promise<void> {
  const subdeps = context.dependencyGraph?.get(dependency) ?? new Set<string>();
  const subdepsArray = [...subdeps];
  if (subdepsArray.length === 0) {
    return;
  }
  for (const [index, subdep] of subdepsArray.entries()) {
    // eslint-disable-next-line no-await-in-loop -- sequential subdep check with early exit
    const subdepUsedFiles = await dependencyAnalyzer.processFilesInBatches(
      sourceFiles,
      subdep,
      context,
    );
    if (subdepUsedFiles.length > 0) {
      info.hasSubDependencyUsage = true;
      break;
    }
    progressOptions?.onProgress?.(sourceFiles[0], index + 1, totalSubdeps);
  }
}

// ---------------------------------------------------------------------------
// Main dependency analysis entry point
// ---------------------------------------------------------------------------

export async function getDependencyInfo(
  dependency: string,
  context: DependencyContext,
  sourceFiles: string[],
  topLevelDependencies: Set<string>,
  progressOptions?: ProgressOptions,
): Promise<DependencyInfo> {
  performanceMonitor.startTimer('getDependencyInfo');

  const memoryStats = memoryOptimizer.checkMemoryUsage();
  if (memoryStats.shouldGC) {
    depInfoCache.clear();
    fileReader.clearCache();
    dependencyAnalyzer.clearCaches();
  }

  const cacheKey = StringOptimizer.intern(
    `${context.cacheScope ?? context.projectRoot}:${dependency}`,
  );
  const cached = depInfoCache.get(cacheKey);
  if (cached !== undefined) {
    performanceMonitor.endTimer('getDependencyInfo');
    return cached;
  }

  const frameworkInfo = getFrameworkInfo(context);
  if (
    frameworkInfo !== null &&
    isFrameworkDevelopmentDependency(dependency, frameworkInfo)
  ) {
    const info = createEmptyDependencyInfo();
    info.requiredByPackages.add(frameworkInfo.corePackage);
    performanceMonitor.endTimer('getDependencyInfo');
    return info;
  }

  if (dependency.startsWith('@types/')) {
    // Intentionally not cached: @types detection result depends on tsconfig
    // and source-file state that can shift between calls in the same run.
    const typesInfo = await handleAtTypesDetection(
      dependency,
      context,
      sourceFiles,
      topLevelDependencies,
      progressOptions,
    );
    performanceMonitor.endTimer('getDependencyInfo');
    return typesInfo;
  }

  performanceMonitor.startTimer('fileProcessing');

  const subdeps = context.dependencyGraph?.get(dependency) ?? new Set<string>();
  const totalSubdeps = subdeps.size;

  const usedInFiles = await detectDependencyUsage(
    dependency,
    context,
    sourceFiles,
    topLevelDependencies,
    progressOptions,
  );
  const info: DependencyInfo = {
    hasSubDependencyUsage: false,
    requiredByPackages: new Set(),
    usedInFiles,
  };

  await checkSubdepsUsage(
    dependency,
    context,
    sourceFiles,
    info,
    totalSubdeps,
    progressOptions,
  );

  performanceMonitor.endTimer('fileProcessing');
  depInfoCache.set(cacheKey, info);
  performanceMonitor.endTimer('getDependencyInfo');
  return info;
}

// ---------------------------------------------------------------------------
// The package being scanned
// ---------------------------------------------------------------------------

export async function findClosestPackageJson(
  startDirectory: string,
): Promise<string> {
  const packageJsonPath = await findUp(FILE_PATTERNS.PACKAGE_JSON, {
    cwd: startDirectory,
  });
  if (packageJsonPath === undefined) {
    // eslint-disable-next-line no-console -- fatal CLI error; process.exit follows
    console.error(chalk.red(MESSAGES.noPackageJson));
    // eslint-disable-next-line unicorn/no-process-exit -- intentional CLI exit on missing package.json
    process.exit(1);
  }
  return packageJsonPath;
}

// ---------------------------------------------------------------------------
// package.json validation helpers
// ---------------------------------------------------------------------------

function warnInvalidDepNames(
  field: string,
  fieldValue: Record<string, unknown>,
): void {
  for (const depName of Object.keys(fieldValue)) {
    if (
      typeof depName !== 'string' ||
      !FILE_PATTERNS.PACKAGE_NAME_REGEX.test(depName)
    ) {
      // eslint-disable-next-line no-console -- real warning surfacing invalid package.json content
      console.warn(
        chalk.yellow(
          `Skipping invalid dependency name in ${field}: ${depName}`,
        ),
      );
    }
  }
}

function validateDependencyFields(
  packageObject: Record<string, unknown>,
): string | undefined {
  for (const field of DEPENDENCY_FIELDS) {
    // eslint-disable-next-line security/detect-object-injection -- field is from DEPENDENCY_FIELDS, a compile-time const string literal array
    const fieldValue = packageObject[field];
    if (fieldValue === undefined) {
      continue; // eslint-disable-line no-continue -- skip absent fields
    }
    if (!isRecord(fieldValue)) {
      return `${field} must be an object`;
    }
    warnInvalidDepNames(field, fieldValue);
  }
  return undefined;
}

function validatePackageJson(packageJson: unknown): {
  valid: boolean;
  error?: string;
} {
  if (!isRecord(packageJson)) {
    return { error: 'package.json must be an object', valid: false };
  }
  const fieldError = validateDependencyFields(packageJson);
  if (fieldError !== undefined) {
    return { error: fieldError, valid: false };
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// getDependencies
// ---------------------------------------------------------------------------

export async function getDependencies(
  packageJsonPath: string,
): Promise<string[]> {
  try {
    const packageJsonString = await readFile(packageJsonPath, 'utf8');
    if (packageJsonString.trim() === '') {
      return [];
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(packageJsonString);
    } catch {
      // eslint-disable-next-line no-console -- real error surfacing malformed package.json to user
      console.error(
        chalk.red(`Invalid JSON in package.json: ${packageJsonPath}`),
      );
      return [];
    }

    const validation = validatePackageJson(parsedJson);
    if (!validation.valid) {
      // eslint-disable-next-line no-console -- real error surfacing invalid package.json to user
      console.error(chalk.red(`Invalid package.json: ${validation.error}`));
      return [];
    }

    // parsedJson has been validated as an object with correct dep field shapes
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- validated above by validatePackageJson; assigning from unknown to a compatible interface
    const packageJson = parsedJson as PackageJson;

    const isValidDep = (dep: string, field: Record<string, string>): boolean =>
      FILE_PATTERNS.PACKAGE_NAME_REGEX.test(dep) &&
      // eslint-disable-next-line security/detect-object-injection -- dep is a key from Object.keys(field)
      !(typeof field[dep] === 'string' && field[dep].startsWith('npm:'));

    const {
      dependencies: depsMap,
      devDependencies: developmentDepsMap,
      peerDependencies: peerDepsMap,
    } = packageJson;

    const dependencies =
      depsMap === undefined
        ? []
        : Object.keys(depsMap).filter((dep) => isValidDep(dep, depsMap));
    const devDependencies =
      developmentDepsMap === undefined
        ? []
        : Object.keys(developmentDepsMap).filter((dep) =>
            isValidDep(dep, developmentDepsMap),
          );
    const peerDependencies =
      peerDepsMap === undefined
        ? []
        : Object.keys(peerDepsMap).filter((dep) =>
            isValidDep(dep, peerDepsMap),
          );

    const allDependencies = [
      ...dependencies,
      ...devDependencies,
      ...peerDependencies,
    ];
    const uniqueDependencies = [...new Set(allDependencies)];
    uniqueDependencies.sort(customSort);
    return uniqueDependencies;
  } catch {
    // eslint-disable-next-line no-console -- real error surfacing package.json read failure
    console.error(chalk.red(`Error reading package.json: ${packageJsonPath}`));
    return [];
  }
}

// ---------------------------------------------------------------------------
// getSourceFiles (placed before getPackageContext to satisfy no-use-before-define)
// ---------------------------------------------------------------------------

export async function getSourceFiles(
  projectDirectory: string,
  ignorePatterns: string[] = [],
  // shallow: only the files directly in projectDirectory
  { shallow = false }: { readonly shallow?: boolean } = {},
): Promise<string[]> {
  // "dir", "dir/" and "dir/**" all exclude the folder and its contents.
  const userIgnores = ignorePatterns.flatMap((pattern) => {
    const trimmed = pattern.replace(/^\.\//u, '').replace(/\/+$/u, '');
    return trimmed === '' ? [] : [trimmed, `${trimmed}/**`];
  });
  const files = await globby([shallow ? '*' : '**/*'], {
    absolute: true,
    cwd: projectDirectory,
    dot: true,
    expandDirectories: false,
    followSymbolicLinks: false,
    gitignore: true,
    ignore: [
      FILE_PATTERNS.NODE_MODULES,
      '**/node_modules/**',
      'dist',
      'coverage',
      'build',
      '.git',
      '*.log',
      '*.lock',
      FILE_PATTERNS.PACKAGE_JSON,
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      // Package-manager releases and bundles name hundreds of packages.
      '.yarn/**',
      '.pnp.*',
      '**/*.min.js',
      '**/*.min.css',
      '**/*.map',
      '**/package-lock.json',
      '**/yarn.lock',
      '**/pnpm-lock.yaml',
      '**/bun.lock',
      '**/npm-shrinkwrap.json',
      ...userIgnores,
    ],
  });

  if (!Array.isArray(files)) {
    return [];
  }

  return files.filter((file) => !isBinaryFileSync(file));
}

// ---------------------------------------------------------------------------
// getPackageContext
// ---------------------------------------------------------------------------

export async function getPackageContext(
  packageJsonPath: string,
  ignorePatterns: string[] = [],
  // The files of the package when the caller has already listed them
  files?: string[],
): Promise<DependencyContext> {
  const projectDirectory = path.dirname(packageJsonPath);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- config files have arbitrary shapes
  const configs: Record<string, any> = {};
  const dependencyGraph = new Map<string, Set<string>>();

  const dependencies = await getDependencies(packageJsonPath);
  for (const dep of dependencies) {
    dependencyGraph.set(dep, new Set<string>());
  }

  const allFiles =
    files ?? (await getSourceFiles(projectDirectory, ignorePatterns));

  for (const file of allFiles) {
    if (isConfigFile(file)) {
      const relativePath = path.relative(projectDirectory, file);
      try {
        // eslint-disable-next-line security/detect-object-injection, no-await-in-loop -- relativePath is a path.relative result from the user's own project tree; sequential parse into shared configs map
        configs[relativePath] = await parseConfigFile(file);
      } catch {
        // Ignore parse errors
      }
    }
  }

  const rawPackageJsonString = await readFile(packageJsonPath, 'utf8');
  const packageJsonString =
    rawPackageJsonString === '' ? '{}' : rawPackageJsonString;
  const rawParsed: unknown = JSON.parse(packageJsonString);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- JSON.parse returns any cast via unknown; structure already validated by getDependencies above
  const packageJson = rawParsed as PackageJson & {
    eslintConfig?: { extends?: string[] | string };
    prettier?: unknown;
    stylelint?: { extends?: string[] | string };
  };

  return {
    configs: {
      [FILE_PATTERNS.PACKAGE_JSON]: packageJson,
      ...configs,
    },
    dependencyGraph,
    projectRoot: path.dirname(packageJsonPath),
    scripts: packageJson.scripts,
  };
}

// ---------------------------------------------------------------------------
// Parallel file processing
// ---------------------------------------------------------------------------

export async function processFilesInParallel(
  files: string[],
  dependency: string,
  context: DependencyContext,
  onProgress?: (processed: number, total: number) => void,
): Promise<string[]> {
  performanceMonitor.startTimer('processFilesInParallel');

  const results: string[] = [];
  const totalErrors = 0;

  const usedFiles = await dependencyAnalyzer.processFilesInBatches(
    files,
    dependency,
    context,
    onProgress,
  );

  for (const file of usedFiles) {
    if (file.length > 0) {
      results.push(file);
    }
  }

  performanceMonitor.endTimer('processFilesInParallel');

  if (totalErrors > 0) {
    // eslint-disable-next-line no-console -- real warning surfacing file processing failures to user
    console.warn(
      chalk.yellow(`\nWarning: ${totalErrors} files had processing errors`),
    );
  }

  return results;
}

export function findSubDependencies(
  dependency: string,
  context: DependencyContext,
): string[] {
  const subdeps = context.dependencyGraph?.get(dependency);
  return subdeps === undefined ? [] : [...subdeps];
}
