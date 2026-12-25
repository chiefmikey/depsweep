# DepSweep

**Find unused dependencies and see what they cost**

[![npm version](https://badge.fury.io/js/depsweep.svg)](https://badge.fury.io/js/depsweep)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/node/v/depsweep)](https://nodejs.org/)
DepSweep is a command-line tool that finds unused dependencies in Node.js projects and estimates their environmental impact.

## Features

- **Dependency analysis**: finds unused dependencies across JavaScript, TypeScript, JSX and TSX files by parsing them
- **Multi-package projects**: scans every package of an npm, Yarn, pnpm, Bun or Lerna workspace in one run
- **Remote scans**: check any public GitHub repository without touching your own checkout
- **Impact reporting**: estimates the data transfer, energy, carbon and water behind each unused dependency
- **Safe cleanup**: critical packages are protected, and nothing is removed without your confirmation
- **Machine-readable output**: JSON to the terminal or to a file

## Quick Start

```bash
npm install -g depsweep
```

Requires Node.js 22.18.0 or newer. Scanning a remote repository also needs npm 11.9 or newer.

```bash
# List unused dependencies without changing anything
depsweep --dry-run

# Add the impact report
depsweep --dry-run --measure-impact

# List every option
depsweep --help
```

Without `--dry-run`, DepSweep lists what it found and asks before removing it.

## Multi-Package Projects

Run DepSweep in the root of a workspace and it checks the root and every member package, each against its own `package.json`. Run it inside one package to check only that package.

```bash
# Every package
depsweep --dry-run

# Every package except the examples
depsweep --dry-run --ignore "examples/*"

# One package
cd packages/core && depsweep --dry-run
```

Members come from `pnpm-workspace.yaml`, from `workspaces` in `package.json`, or from `lerna.json`.

- A package's dependency counts as used when that package uses it, or when a script or configuration file in the workspace root does. If only a sibling package uses it, it is reported, because the sibling should declare it.
- A dependency of the root counts as used when anything in the workspace uses it.
- One confirmation covers the whole workspace. Each dependency is then removed from the package that declares it.

## Scanning a GitHub Repository

```bash
depsweep facebook/react
```

Pass `owner/repo` to scan a repository you have not cloned. DepSweep makes a shallow clone in a temporary directory, installs its dependencies with npm (install scripts off, the repository's `.npmrc` ignored), scans it and deletes the clone. A remote scan never removes anything. It needs npm 11.9 or newer, because older versions can run a repository's code even with install scripts off; Node.js 22 comes with npm 10, so update it with `npm install -g npm@11`. If npm cannot install a repository, DepSweep warns that results may be incomplete.

## JSON Output

```bash
# Print JSON to the terminal
depsweep --json

# Write it to a file
depsweep --json --output report.json

# Scan a remote repository with impact data
depsweep owner/repo --json --measure-impact --output report.json
```

JSON mode only reports: it never prompts and never removes anything. `--output` applies together with `--json`.

In a workspace, the top level of the report describes the root package and `workspaces` holds one entry per member:

```json
{
  "project": "my-workspace",
  "packageManager": "pnpm",
  "totalDependencies": 12,
  "unusedDependencies": [],
  "protectedDependencies": ["typescript"],
  "workspaces": [
    {
      "project": "@my/core",
      "path": "packages/core",
      "totalDependencies": 4,
      "unusedDependencies": ["lodash"],
      "protectedDependencies": []
    }
  ],
  "timestamp": "2026-01-01T00:00:00.000Z",
  "version": "2.2.0"
}
```

## Options

| Option             | Short | Description                                            |
| ------------------ | ----- | ------------------------------------------------------ |
| `--verbose`        | `-v`  | Display detailed usage information                     |
| `--aggressive`     | `-a`  | Allow removal of protected dependencies                |
| `--safe <deps>`    | `-s`  | Comma-separated dependencies that will not be removed  |
| `--ignore <paths>` | `-i`  | Comma-separated patterns to ignore while scanning      |
| `--measure-impact` | `-m`  | Measure the impact of unused dependencies              |
| `--dry-run`        | `-d`  | Run without making changes                             |
| `--fail-on-unused` |       | Exit with code 1 when unused dependencies are found    |
| `--no-progress`    | `-n`  | Disable the progress bar                               |
| `--json`           |       | Output results as JSON                                 |
| `--output <file>`  | `-o`  | Write JSON results to a file                           |
| `--quick-check`    |       | With `--json -m`, skip transitive size lookup (faster) |
| `--version`        |       | Display the installed version                          |
| `--help`           | `-h`  | Display help                                           |

Use it in CI. It prints the report, removes nothing and fails the step when something is unused:

```bash
npx depsweep --fail-on-unused
```

## Protected Dependencies

DepSweep does not offer to remove packages that projects commonly need without importing them, such as build tools, test runners, linters and framework runtimes. Protect more of your own with `--safe`:

```bash
depsweep --safe "lodash,moment" --dry-run
```

`--aggressive` allows protected packages to be removed too, so pair it with `--dry-run` first.

## Environmental Impact

With `--measure-impact`, DepSweep reports for each unused dependency its unpacked size, the monthly data transferred for it, and the energy, carbon and water that transfer represents.

- Only `dependencies` count. `devDependencies` are not installed by the people who install your package, so they are given no impact.
- The estimate scales with how often **your** package is downloaded from npm, looked up by the `name` in `package.json`. A project marked `"private": true` or not published on npm has no downloads, so its impact is zero.
- Package sizes and download counts come from the npm APIs. The energy and carbon constants are printed with their sources at the end of the report.

These are estimates of transfer at npm scale, not measurements of your own machines.

## Testing

```bash
npm test                # all tests
npm run test:coverage   # with coverage
npm run test:unit
npm run test:e2e
```

## Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) for details.

### Development Setup

```bash
# Clone the repository
git clone https://github.com/chiefmikey/depsweep.git
cd depsweep

# Install dependencies
npm install

# Build the project
npm run build

# Run tests
npm test

# Link for local development
npm link
```

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Acknowledgments

- Environmental impact calculations based on peer-reviewed research from IEA, EPA, USDA, and other scientific organizations
- Thanks to all contributors and the open-source community

## Support

- **Issues**: [GitHub Issues](https://github.com/chiefmikey/depsweep/issues)
- **Discussions**: [GitHub Discussions](https://github.com/chiefmikey/depsweep/discussions)
- **Documentation**: [GitHub Wiki](https://github.com/chiefmikey/depsweep/wiki)

---

**DepSweep - Optimizing dependencies, reducing waste, building sustainably**
