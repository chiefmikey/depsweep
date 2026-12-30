# DepSweep

## Project Overview

CLI tool for automated dependency cleanup with environmental impact reporting. Scans projects for unused npm dependencies using AST analysis.

## Tech Stack

- **Language:** TypeScript (ESM, strict mode)
- **Runtime:** Node.js >=22.18.0
- **CLI:** Commander.js with JSON output mode
- **AST:** Babel parser + traverse for import detection
- **Testing:** Jest 30 + ts-jest
- **Linting:** ESLint 10 (own flat config, not mikey-pro) + Prettier

## Architecture

- `src/index.ts` — CLI entry, main() with Commander.js, terminal and JSON output, removal
- `src/scan.ts` — scans one package: files, detection, held-back split; workspace members get a second pass over the root's config files and scripts
- `src/workspaces.ts` — workspace discovery (pnpm-workspace.yaml, package.json `workspaces`, lerna.json), never outside the root
- `src/remoteInstall.ts` — installs an untrusted clone with npm, scripts off, manifests rewritten only for the install; refuses npm older than 11.9, which runs repository scripts regardless
- `src/global-impact.ts` — npm registry metadata fetcher, transitive size resolver, global impact calculator
- `src/helpers.ts` — Dep analysis (isDependencyUsedInFile w/ AST), formatting, package manager detection
- `src/utils.ts` — getDependencyInfo, getSourceFiles, AST file scanning
- `src/constants.ts` — Protected deps lists, env constants, config patterns
- `src/performance-optimizations.ts` — OptimizedDependencyAnalyzer, LRU cache
- `src/interfaces.ts` — TypeScript types (ScanResult, GlobalImpact, UnusedDepInfo, GlobalScanResult, etc.)
- `scripts/` — generate-report.js, generate-pr-body.js (JSON->markdown)
- `test/` — Jest tests (**tests**/, **mocks**/, setup.ts)

## Commands

```bash
npm run build          # tsc + chmod +x dist/index.js
npm run validate       # type-check + lint + test:coverage:check (full CI)
npm run precommit      # lint + test:unit (quick check)
npm test               # jest (all test files including utils.test.ts)
npm run lint           # eslint src/**/*.ts
npm run dev            # tsc --watch
npm run dev:run        # build + run
```

## Merge and Release

- Main requires the `test` and `quality` checks plus one approval; after both are green, the owner merges with `gh pr merge <n> --squash --admin`
- Release: `gh workflow run publish.yml -f version_type=patch|minor|major -f dry_run=false` on main. npm and the git tag hold the version; `package.json` stays 1.0.0. A run first creates any release missing for the latest npm version (`scripts/ensure-release.js`)

## Usage Modes

- **Local scan:** `depsweep` (scans current project)
- **Workspace scan:** in a workspace root, the root plus every member; inside a member, that member only
- **Remote scan:** `depsweep owner/repo` (clones, installs, scans, cleans up — implicit --dry-run)
- **JSON output:** `depsweep --json` or `depsweep owner/repo --json --output report.json`
- **Quick check:** `depsweep --quick-check` (skip transitive dep size resolution for speed)
- **CI scan:** Issue titled `depsweep: owner/repo` triggers scan-request.yml (maintainers only); `gh workflow run scan-request.yml -f repo=owner/repo` runs the same scan without an issue

## Environmental Impact Model

- **Global impact** for `dependencies`: uses real npm download counts * package size * verified energy constants
- **No impact** for `devDependencies`: not installed by consumers, would require assumptions
- Formula: `downloads * totalSizeGB * ENERGY_PER_GB * carbonIntensity`
- All inputs from npm APIs (downloads, unpackedSize) or verified published constants (IEA, EPA, EIA, USDA)
- Deep mode (default): resolves full transitive dependency tree sizes from registry
- Quick mode (`--quick-check`): direct dep unpackedSize only, skips transitive resolution

## Detection Flow

1. `getSourceFiles()` collects project files via globby
2. `getDependencies()` excludes `optionalDependencies`
3. `getDependencyInfo()` runs a 9-layer detection pipeline (regex, package.json config, scripts, binaries, framework plugins, vitest coverage, ESLint resolvers, peer deps, subdeps)
4. `@types/` packages: `isTypePackageUsed()` with peer dep checks + AST
5. Protected dependencies: exact name/pattern matching in constants.ts

## Conventions

- ESM project: use `import`, never `require` in source
- Conventional commits: `feat:`, `fix:`, `chore:`, etc.
- Babel 8, js-tokens and obug are ESM-only: jest transforms them (see `jest.config.ts`); no traverse interop shim
- `jest.clearAllMocks()` doesn't clear `mockResolvedValueOnce` — use `mockReset()`

## Testing

- **Framework:** Jest 30 + ts-jest
- **Location:** `test/__tests__/` (unit, e2e, performance)
- **Run:** `npm test`, `npm run test:unit`, `npm run test:e2e`
- **Coverage:** `npm run test:coverage`
