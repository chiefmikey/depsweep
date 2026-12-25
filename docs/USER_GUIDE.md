# DepSweep User Guide

The [README](../README.md) covers installation, every option and JSON output. This guide covers how to read a scan and what to do when a result looks wrong.

## A First Scan

```bash
cd /path/to/your/project
npm install
depsweep --dry-run
```

Install dependencies first. DepSweep reads the installed packages to learn which commands they provide and which other packages they need, so a scan without `node_modules` is less accurate, and DepSweep says so.

`--dry-run` only reports. Without it, DepSweep shows the same list and asks before it removes anything.

## Reading the Results

```
Detected unused dependencies:
- left-pad
- my-helper [safe]
- typescript [protected]
```

- A plain name is unused and will be removed if you confirm.
- `[safe]` means you listed it in `--safe`. It stays.
- `[protected]` means nothing seems to use it, but it is a package projects often need without importing it. It stays unless you pass `--aggressive`.

`--verbose` adds a table of every dependency with the files that use it.

## What Counts as Use

- imports and requires in JavaScript, TypeScript, JSX and TSX, including dynamic ones
- names in configuration files and in the configuration fields of `package.json`
- commands in `package.json` scripts, matched to the package that provides them
- plugins and presets that a tool loads by a short name, such as ESLint plugins
- `@types` packages for something the project uses
- packages another dependency asks for as a peer

Files ignored by `.gitignore` are not read.

## Ignoring Files

```bash
depsweep --dry-run --ignore "examples/**,legacy"
```

An ignored file cannot count as use. If you ignore your tests, everything only the tests need is reported as unused, so ignore only folders that are not part of the project.

## Multi-Package Projects

In a workspace root, DepSweep checks the root and every member package. Inside a member, it checks that package only.

A package's own dependency is reported when neither the package nor the root's scripts and configuration files use it, even if a sibling package does. The sibling only works because the package manager happened to put the dependency within its reach, so declare it there before you remove it here.

To leave a package out, ignore its folder: `--ignore "packages/legacy"`.

## Using It in CI

```yaml
- run: npm ci
- run: npx depsweep --fail-on-unused --no-progress
```

The step fails when something is unused. Keep a dependency you know you need with `--safe`:

```bash
npx depsweep --fail-on-unused --no-progress --safe "some-package,another"
```

## When a Result Looks Wrong

- **A dependency you need is listed.** It is probably loaded in a way DepSweep cannot see, such as a name built at run time. Add it to `--safe`, and please [open an issue](https://github.com/chiefmikey/depsweep/issues) so detection can learn it.
- **Many dependencies are listed at once.** Check that `node_modules` is installed and that `--ignore` does not cover code that uses them.
- **You removed something you needed.** Restore `package.json` and the lockfile from version control and install again.
- **A large project is slow.** Leave out folders that are not part of the project with `--ignore`, or run DepSweep inside one package.

## Impact Figures

`--measure-impact` estimates the traffic your published package causes by carrying an unused dependency. The [README](../README.md#environmental-impact) explains what is counted. A private or unpublished project has no downloads, so it has no figures.
