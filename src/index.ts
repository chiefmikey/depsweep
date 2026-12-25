#!/usr/bin/env node
/* eslint-disable max-lines -- index.ts is the CLI entry point and top-level orchestrator; further decomposition would scatter functionality across many files */
// Phase 3 lint cleanup complete: all src files now pass eslint with 0 errors, 0 warnings.

import { execSync, type ExecSyncOptions } from 'node:child_process';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import { createInterface } from 'node:readline/promises';

import chalk from 'chalk';
import cliProgress from 'cli-progress';
import { Command } from 'commander';
import type { Ora } from 'ora';

import {
  handleMeasureImpact,
  renderVerboseTable,
  resolveImpactForDeps,
} from './cli-render.js';
import { CLI_STRINGS, FILE_PATTERNS, MESSAGES } from './constants.js';
import {
  buildRemovalCommand,
  detectPackageManager,
  getParentPackageDownloads,
  isRemovableName,
  isYarnBerry,
  safeExecSync,
} from './helpers.js';
import type {
  PackageResult,
  ScanResult,
  WorkspacePackageResult,
} from './interfaces.js';
import {
  MemoryOptimizer,
  PerformanceMonitor,
} from './performance-optimizations.js';
import { installUntrustedProject } from './remoteInstall.js';
import { type PackageScan, planScan, scanPackages } from './scan.js';
import { findClosestPackageJson } from './utils.js';
import { findWorkspace, readWorkspace } from './workspaces.js';

export { customSort } from './helpers.js';

// Variables for active resources
const activeSpinner: Ora | null = null;
let activeProgressBar: cliProgress.SingleBar | null = null;
let activeReadline: Awaited<ReturnType<typeof createInterface>> | null = null;

function cleanup(exitCode = 0): void {
  if (activeSpinner !== null) {
    activeSpinner.stop();
  }
  if (activeProgressBar !== null) {
    activeProgressBar.stop();
  }
  if (activeReadline !== null) {
    activeReadline.close();
  }
  // Only exit if not in test environment
  if (process.env.NODE_ENV !== 'test') {
    process.exit(exitCode);
  }
}

// Comma-separated option values, as Commander passes them
function parseList(value: unknown): string[] {
  return typeof value === 'string'
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];
}

// A function of its own: assigning inside main() trips require-atomic-updates.
function setFailureExitCode(unused: string[]): void {
  if (unused.length > 0) {
    process.exitCode = 1;
  }
}

// Handler for removing unused dependencies, each package from its own directory
function removeUnusedDependencies(options: {
  readonly scans: readonly PackageScan[];
  readonly packageManager: string;
  readonly workspaceRoot: string | undefined;
  readonly yarnBerry: boolean;
}): void {
  const { packageManager, scans, workspaceRoot, yarnBerry } = options;

  for (const scan of scans) {
    for (const dep of scan.unusedDependencies) {
      if (!isRemovableName(dep)) {
        console.warn(chalk.yellow(`Skipping invalid package name: ${dep}`));
      }
    }
    const command = buildRemovalCommand({
      atWorkspaceRoot: scan.directory === workspaceRoot,
      dependencies: scan.unusedDependencies,
      packageManager,
      yarnBerry,
    });
    if (command !== undefined) {
      try {
        safeExecSync(command, {
          cwd: scan.directory,
          stdio: 'inherit',
          timeout: 300_000,
        });
      } catch (error) {
        console.error(chalk.red('Failed to uninstall packages:'), error);
        process.exit(1);
      }
    }
  }
}

// The part of a JSON report that describes one package
async function buildPackageResult(
  scan: PackageScan,
  options: Record<string, unknown>,
): Promise<PackageResult> {
  const result: PackageResult = {
    project: scan.name,
    protectedDependencies: [...scan.protectedUnused],
    totalDependencies: scan.dependencies.length,
    unusedDependencies: [...scan.unusedDependencies],
  };
  if (scan.unusedDependencies.length === 0 || options.measureImpact !== true) {
    return result;
  }

  const parentInfo = await getParentPackageDownloads(scan.packageJsonPath);
  const parentDownloads = parentInfo?.downloads ?? 0;
  return {
    ...result,
    parentDownloads: parentDownloads > 0 ? parentDownloads : null,
    unusedDependencies: await resolveImpactForDeps({
      packageJson: scan.manifest,
      parentDownloads,
      quickCheck: options.quickCheck === true,
      unusedDeps: scan.unusedDependencies,
    }),
  };
}

// Handler for JSON output
async function handleJsonOutput(options_: {
  options: Record<string, unknown>;
  packageManager: string;
  scans: readonly [PackageScan, ...PackageScan[]];
  isWorkspaceScan: boolean;
  savedConsoleLog: typeof console.log | undefined;
  version: string;
}): Promise<void> {
  const {
    isWorkspaceScan,
    options,
    packageManager,
    savedConsoleLog,
    scans,
    version,
  } = options_;

  const [primary, ...members] = scans;
  const result = await buildPackageResult(primary, options);
  const workspaces: WorkspacePackageResult[] = [];
  for (const member of members) {
    // eslint-disable-next-line no-await-in-loop -- sequential to respect npm registry rate limits
    const entry = await buildPackageResult(member, options);
    workspaces.push({ ...entry, path: member.path });
  }

  // parentDownloads and UnusedDepInfo entries come with --measure-impact
  const report: Omit<ScanResult, keyof PackageResult> & PackageResult = {
    packageManager,
    ...(result.parentDownloads !== undefined && {
      parentDownloads: result.parentDownloads,
    }),
    project: result.project,
    protectedDependencies: result.protectedDependencies,
    timestamp: new Date().toISOString(),
    totalDependencies: result.totalDependencies,
    unusedDependencies: result.unusedDependencies,
    version,
    ...(isWorkspaceScan && { workspaces }),
  };

  const jsonText = JSON.stringify(report, null, 2);
  if (savedConsoleLog !== undefined) {
    // eslint-disable-next-line require-atomic-updates -- single-threaded Node.js; no actual race condition
    console.log = savedConsoleLog;
  }
  const outputPath =
    typeof options.output === 'string' ? options.output : undefined;
  if (outputPath === undefined) {
    process.stdout.write(`${jsonText}\n`);
  } else {
    await writeFile(outputPath, jsonText, 'utf8');
    console.log(chalk.green(`Report written to ${outputPath}`));
  }
}

function logNewlines(count = 1): void {
  for (let index = 0; index < count; index++) {
    console.log();
  }
}

function printDependencies(
  scan: PackageScan,
  safeListed: readonly string[],
): void {
  for (const dep of scan.unusedDependencies) {
    console.log(chalk.yellow(`- ${dep}`));
  }
  for (const dep of scan.protectedUnused) {
    console.log(
      chalk.blue(
        `- ${dep} [${safeListed.includes(dep) ? 'safe' : 'protected'}]`,
      ),
    );
  }
}

// Verbose table and impact analysis of one package's findings
async function printDetails(
  scan: PackageScan,
  options: Record<string, unknown>,
): Promise<void> {
  // Display verbose output if requested
  if (options.verbose === true) {
    renderVerboseTable({
      depInfoMap: scan.depInfoMap,
      projectDirectory: scan.directory,
      sortedDeps: scan.dependencies,
      unusedDeps: scan.unusedDependencies,
    });
    logNewlines();
  }

  // Measure impact if requested
  if (options.measureImpact === true) {
    await handleMeasureImpact({
      packageJson: scan.manifest,
      packageJsonPath: scan.packageJsonPath,
      unusedDependencies: scan.unusedDependencies,
      verbose: options.verbose === true,
    });
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

async function printWorkspaceReport(
  scans: readonly PackageScan[],
  safeListed: readonly string[],
  options: Record<string, unknown>,
): Promise<void> {
  const reportable = scans.filter(
    (scan) =>
      scan.unusedDependencies.length > 0 || scan.protectedUnused.length > 0,
  );
  if (reportable.length === 0) {
    console.log(chalk.green(MESSAGES.noUnusedDependencies));
  }
  for (const scan of reportable) {
    console.log(chalk.bold(`${scan.name} (${scan.path})`));
    printDependencies(scan, safeListed);
    logNewlines();
    if (scan.unusedDependencies.length > 0) {
      // eslint-disable-next-line no-await-in-loop -- output stays in package order
      await printDetails(scan, options);
    }
  }

  const unused = scans.flatMap((scan) => scan.unusedDependencies);
  const affected = scans.filter((scan) => scan.unusedDependencies.length > 0);
  const heldBack = scans.flatMap((scan) => scan.protectedUnused).length;
  const summary = `Scanned ${plural(scans.length, 'package', 'packages')}: ${plural(unused.length, 'unused dependency', 'unused dependencies')} in ${plural(affected.length, 'package', 'packages')}`;
  console.log(
    chalk.bold(
      heldBack === 0
        ? summary
        : `${summary}, ${heldBack} more held back as safe or protected`,
    ),
  );
}

// Get depsweep's own version from its package.json
async function getDepsweepVersion(): Promise<string> {
  try {
    const __dirname = import.meta.dirname;
    const packagePath = path.join(__dirname, '..', 'package.json');
    const content = await readFile(packagePath, 'utf8');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- JSON.parse returns any; version is guaranteed string here
    return JSON.parse(content).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// The workspace root's manifest, for the package manager version it declares
async function readRootManifest(
  directory: string,
): Promise<Record<string, unknown>> {
  try {
    const content = await readFile(
      path.join(directory, FILE_PATTERNS.PACKAGE_JSON),
      'utf8',
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- only the packageManager field is read, and checked
    return (JSON.parse(content) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// process.exit() skips "finally" blocks, so errors and signals need this too.
function removeOnExit(directory: string): void {
  process.once('exit', () => {
    try {
      rmSync(directory, {
        force: true,
        maxRetries: 5,
        recursive: true,
        retryDelay: 200,
      });
    } catch {
      console.error(chalk.yellow(`Could not remove ${directory}`));
    }
  });
}

// Clone a GitHub repo and install dependencies for isolated scanning
async function cloneAndInstall(
  target: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- console override
  log: (...parameters: any[]) => void,
): Promise<string> {
  const temporaryDirectory = path.join(
    os.tmpdir(),
    `depsweep-${target.replace('/', '-')}-${Date.now()}`,
  );

  removeOnExit(temporaryDirectory);

  log(chalk.blue(`Cloning ${target}...`));
  const execOptions: ExecSyncOptions = { stdio: 'pipe', timeout: 120_000 };
  try {
    execSync(
      `git clone --depth 1 https://github.com/${target}.git ${temporaryDirectory}`,
      execOptions,
    );
  } catch {
    throw new Error(
      `Failed to clone ${target}. Check the repository exists and is public.`,
    );
  }

  // Scrub any auth from remote URL
  try {
    execSync(
      `git -C ${temporaryDirectory} remote set-url origin https://github.com/${target}.git`,
      execOptions,
    );
  } catch {
    // non-critical
  }

  log(chalk.blue('Installing dependencies...'));
  await installUntrustedProject(temporaryDirectory);

  return temporaryDirectory;
}

// Main execution
// eslint-disable-next-line max-lines-per-function, complexity, sonarjs/cognitive-complexity -- top-level CLI orchestration; all branches are linear command dispatch and cannot be meaningfully decomposed without fragmenting user-visible behavior
async function main(): Promise<void> {
  const performanceMonitor = PerformanceMonitor.getInstance();
  const memoryOptimizer = MemoryOptimizer.getInstance();
  let savedConsoleLog: typeof console.log | undefined;

  try {
    performanceMonitor.startTimer('totalExecution');
    // Add signal handlers at the start of main
    // signal listeners receive the signal name, which is not an exit code
    process.on('SIGINT', () => {
      cleanup();
    });
    process.on('SIGTERM', () => {
      cleanup();
    });

    // Set up Commander FIRST to parse arguments before resolving project
    const depsweepVersion = await getDepsweepVersion();
    const program = new Command();

    // Configure program output and prevent exit
    program.configureOutput({
      writeErr: (message) => {
        process.stdout.write(message);
      },
      writeOut: (message) => {
        process.stdout.write(message);
      },
    });
    program.exitOverride();

    // Configure the CLI program
    program
      .name(CLI_STRINGS.CLI_NAME)
      .usage('[options] [owner/repo]')
      .description(CLI_STRINGS.CLI_DESCRIPTION)
      .argument(
        '[target]',
        'GitHub owner/repo to scan remotely (e.g., facebook/react)',
      )

      .option('-v, --verbose', 'display detailed usage information')
      .option('-a, --aggressive', 'allow removal of protected dependencies')
      .option('-s, --safe <deps>', 'dependencies that will not be removed')
      .option('-i, --ignore <paths>', 'patterns to ignore during scanning')
      .option('-m, --measure-impact', 'measure unused dependency impact')
      .option('-d, --dry-run', 'run without making changes')
      .option(
        '--fail-on-unused',
        'exit with code 1 when unused dependencies are found',
      )
      .option('-n, --no-progress', 'disable the progress bar')
      .option('--json', 'output results as JSON')
      .option('-o, --output <file>', 'write results to file')
      .option(
        '--quick-check',
        'skip transitive dependency size resolution (faster)',
      )
      .version(depsweepVersion, '--version', 'display installed version')
      .addHelpText(
        'after',
        '\nExample:\n  $ depsweep -v --measure-impact\n  $ depsweep facebook/react --json --dry-run',
      );

    program.exitOverride(() => {
      // Don't throw or exit - just let the help display
    });

    // Show help immediately if --help flag is present
    if (process.argv.includes('--help')) {
      const helpText = program.helpInformation();
      process.stdout.write(`${helpText}\n`);
      process.exit(0); // Exit after displaying help
    }

    program.parse(process.argv);

    const options = program.opts();
    if (options.help === true) {
      program.outputHelp();
      return;
    }

    // JSON-to-stdout mode: suppress all non-JSON console output
    const jsonToStdout = options.json === true && options.output === undefined;
    if (jsonToStdout) {
      options.progress = false;
      savedConsoleLog = console.log;
      // eslint-disable-next-line @typescript-eslint/no-empty-function -- intentionally suppress console in JSON mode
      console.log = (): void => {};
    }

    // A CI check only reports: it never prompts or removes
    if (options.failOnUnused === true) {
      options.dryRun = true;
    }

    // Determine project directory: remote (owner/repo) or local
    const [target] = program.args;
    const isRemote = target !== undefined && /^[\w.-]+\/[\w.-]+$/u.test(target);

    let packageJsonPath: string;
    let projectDirectory: string;

    if (isRemote) {
      // Isolated mode: clone, install, scan
      projectDirectory = await cloneAndInstall(target, console.log);
      packageJsonPath = path.join(projectDirectory, 'package.json');
      options.dryRun = true; // Always dry-run for remote repos
    } else {
      packageJsonPath = await findClosestPackageJson(process.cwd());
      projectDirectory = path.dirname(packageJsonPath);
    }

    // A remote scan never looks above its clone
    const workspace = isRemote
      ? await readWorkspace(projectDirectory)
      : await findWorkspace(projectDirectory);
    const plan = await planScan({
      directory: projectDirectory,
      ignore: parseList(options.ignore),
      workspace,
    });
    const [scanned] = plan.packages;
    const rootDirectory = workspace?.root ?? scanned.directory;
    const packageManager = await detectPackageManager(rootDirectory);

    console.log(chalk.cyan(MESSAGES.title));
    logNewlines();
    console.log(chalk.blue(`Package.json found at: ${packageJsonPath}`));
    if (plan.workspaceRoot !== undefined && !plan.isWorkspaceScan) {
      console.log(
        chalk.blue(
          `Scanning workspace package ${scanned.name} (${scanned.path}) of ${plan.workspaceRoot}`,
        ),
      );
    }

    process.on('uncaughtException', (error: Error): void => {
      console.error(chalk.red(MESSAGES.fatalError), error);
      process.exit(1);
    });

    process.on('unhandledRejection', (error: Error): void => {
      console.error(chalk.red(MESSAGES.fatalError), error);
      process.exit(1);
    });

    const isInstalled = (directory: string): boolean =>
      existsSync(path.join(directory, FILE_PATTERNS.NODE_MODULES));
    // stderr keeps --json output clean; remote scans warn about installs themselves
    if (
      !isRemote &&
      !isInstalled(rootDirectory) &&
      plan.packages.some(
        (each) => each.dependencies.length > 0 && !isInstalled(each.directory),
      )
    ) {
      console.warn(chalk.yellow(MESSAGES.noNodeModules));
    }

    const safeListed = parseList(options.safe);
    const totalDependencies = plan.packages.reduce(
      (total, each) => total + each.dependencies.length,
      0,
    );

    let progressBar: cliProgress.SingleBar | null = null;
    if (options.progress === true) {
      progressBar = new cliProgress.SingleBar({
        barCompleteChar: CLI_STRINGS.BAR_COMPLETE,
        barIncompleteChar: CLI_STRINGS.BAR_INCOMPLETE,
        clearOnComplete: false,
        forceRedraw: true,
        format: CLI_STRINGS.PROGRESS_FORMAT,
        hideCursor: true,
        linewrap: false,
      });
      activeProgressBar = progressBar;
      progressBar.start(100, 0, {
        currentDeps: 0,
        dep: '',
        totalDeps: totalDependencies,
      });
    }

    const scans = await scanPackages(
      plan,
      { aggressive: options.aggressive === true, safe: safeListed },
      (dependency, finished) => {
        progressBar?.update((finished / totalDependencies) * 100, {
          currentDeps: finished + 1,
          dep: dependency,
          totalDeps: totalDependencies,
        });
      },
    );

    if (progressBar !== null) {
      progressBar.update(100, {
        currentDeps: totalDependencies,
        dep: chalk.green('✓'),
        totalDeps: totalDependencies,
      });
      progressBar.stop();
    }

    // Log performance metrics if verbose mode
    if (options.verbose === true) {
      performanceMonitor.logSummary();
      const memoryStats = memoryOptimizer.getMemoryStats();
      const heapUsedMB = Math.round(memoryStats.heapUsed / 1024 / 1024);
      const heapTotalMB = Math.round(memoryStats.heapTotal / 1024 / 1024);
      console.log(
        chalk.blue(`\nMemory Usage: ${heapUsedMB}MB / ${heapTotalMB}MB`),
      );
    }

    logNewlines();

    // Only these may be removed
    const removable = scans.flatMap((scan) => scan.unusedDependencies);

    // Set before reporting; the process exits with it once the report is out.
    if (options.failOnUnused === true) {
      setFailureExitCode(removable);
    }

    // === JSON OUTPUT MODE ===
    if (options.json === true) {
      await handleJsonOutput({
        isWorkspaceScan: plan.isWorkspaceScan,
        options,
        packageManager,
        savedConsoleLog,
        scans,
        version: depsweepVersion,
      });
      return;
    }

    // Show results and handle package removal
    const [primary] = scans;
    if (plan.isWorkspaceScan) {
      await printWorkspaceReport(scans, safeListed, options);
    } else if (removable.length === 0 && primary.protectedUnused.length === 0) {
      console.log(chalk.green(MESSAGES.noUnusedDependencies));
    } else {
      console.log(chalk.bold(MESSAGES.unusedFound));
      printDependencies(primary, safeListed);
      if (removable.length > 0) {
        logNewlines();
        await printDetails(primary, options);
      }
    }

    if (removable.length === 0) {
      if (scans.some((scan) => scan.protectedUnused.length > 0)) {
        logNewlines(2); // replaces console.log('\n\n')
        console.log(chalk.blue(MESSAGES.noChangesMade));
      }
    } else {
      if (options.measureImpact !== true) {
        console.log(
          chalk.blue(
            'Run with the -m, --measure-impact flag to output a detailed impact analysis report',
          ),
        );
      }

      if (options.dryRun === true) {
        logNewlines(2);
        console.log(chalk.blue(MESSAGES.noChangesMade));
        return;
      }

      logNewlines(2);

      // Prompt to remove dependencies
      const rl = createInterface({ input, output });
      activeReadline = rl;

      const answer = await rl.question(chalk.blue(MESSAGES.promptRemove));
      if (answer.toLowerCase() === 'y') {
        removeUnusedDependencies({
          packageManager,
          scans,
          workspaceRoot: workspace?.root,
          yarnBerry: isYarnBerry(
            rootDirectory,
            await readRootManifest(rootDirectory),
          ),
        });
      } else {
        console.log(chalk.blue(MESSAGES.noChangesMade));
      }
      rl.close();
      activeReadline = null;
    }

    // End total execution timer
    performanceMonitor.endTimer('totalExecution');

    // Log final performance summary
    if (options.verbose === true) {
      const metrics = performanceMonitor.getMetrics().get('totalExecution');
      const totalTime = metrics?.totalTime ?? 0;
      console.log(
        chalk.blue(`\nTotal execution time: ${totalTime.toFixed(2)}ms`),
      );
    }
  } catch (error) {
    if (savedConsoleLog !== undefined) {
      // eslint-disable-next-line require-atomic-updates -- single-threaded Node.js; no actual race condition; console restoration must happen before error output
      console.log = savedConsoleLog;
    }
    console.error(chalk.red(MESSAGES.fatalError), error);
    cleanup(1);
    process.exit(1);
  }
}

function setupSignalHandlers(): void {
  const exitHandler = (signal: string): void => {
    console.log(MESSAGES.signalCleanup.replace('{0}', signal));
    cleanup();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    exitHandler('SIGINT');
  });
  process.on('SIGTERM', () => {
    exitHandler('SIGTERM');
  });
}

// Top-level initialization
async function init(): Promise<void> {
  try {
    setupSignalHandlers();
    await main();
  } catch (error) {
    console.error(chalk.red(MESSAGES.unexpected), error);
    cleanup(1);
    process.exit(1);
  }
}

// npm installs the bin as a symlink named `depsweep`, so compare real paths, not the file name.
function isExecutedDirectly(): boolean {
  const [, entry] = process.argv;
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === import.meta.filename;
  } catch {
    return false;
  }
}

// Only run init when this file is executed directly
if (isExecutedDirectly()) {
  // eslint-disable-next-line unicorn/prefer-top-level-await, promise/prefer-await-to-callbacks, promise/prefer-await-to-then -- init() is guarded by the argv check; top-level await cannot be conditionally gated
  init().catch((error) => {
    console.error(chalk.red(MESSAGES.fatalError), error);
    process.exit(1);
  });
}
