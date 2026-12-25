/**
 * report-data.js
 *
 * Shared by generate-report.js and generate-pr-body.js: reads DepSweep scan
 * JSON and turns it into safe markdown pieces.
 *
 * Every name and path in a report comes from an untrusted repository, so all of
 * them go through code().
 */

import { readFileSync } from 'node:fs';

/** GitHub rejects comments and PR bodies over 65536 characters. */
export const MAX_OUTPUT = 59_000;

export const DEV_NOTE =
  'devDependencies are not installed by consumers, so they have no such figure.';

export async function readInput() {
  const filePath = process.argv[2];
  if (filePath) return readFileSync(filePath, 'utf-8');

  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

// ---------------------------------------------------------------------------
// Markdown safety
// ---------------------------------------------------------------------------

/**
 * A code span keeps GitHub from pinging @mentions, linking issues or rendering
 * HTML. The replacements stop a value from closing the span, splitting a table
 * cell or starting a new line.
 */
export function code(value, maxLength = 214) {
  let text = String(value ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .replaceAll('`', "'")
    .replaceAll('|', '¦')
    .replaceAll('<', '‹')
    .replaceAll('>', '›')
    .trim();
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}...`;
  return `\`${text || '(unnamed)'}\``;
}

// ---------------------------------------------------------------------------
// Reading the JSON
// ---------------------------------------------------------------------------

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const count = (value) =>
  Number.isInteger(value) && value >= 0 ? value : undefined;

const positive = (value) =>
  Number.isFinite(value) && value > 0 ? value : undefined;

const list = (value) => (Array.isArray(value) ? value : []);

/** An unused entry is a name, or an object when impact was measured. */
function readEntry(raw) {
  if (typeof raw === 'string') return { name: raw };
  if (!isObject(raw) || typeof raw.name !== 'string') return undefined;
  return {
    name: raw.name,
    type: ['dependency', 'devDependency'].includes(raw.category)
      ? raw.category
      : undefined,
    size: positive(raw.unpackedSize),
    impact: isObject(raw.impact) ? raw.impact : undefined,
  };
}

function readPackage(raw) {
  return {
    name: raw.project,
    path: typeof raw.path === 'string' ? raw.path : undefined,
    total: count(raw.totalDependencies),
    unused: list(raw.unusedDependencies).map(readEntry).filter(Boolean),
    protected: list(raw.protectedDependencies).filter(
      (dep) => typeof dep === 'string',
    ),
  };
}

/** The root package first, then any workspace members in the given order. */
export function readPackages(data) {
  return [data, ...list(data.workspaces).filter(isObject)].map(readPackage);
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

export function formatBytes(bytes) {
  if (positive(bytes) === undefined) return undefined;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(
    Math.max(Math.floor(Math.log(bytes) / Math.log(1024)), 0),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatAmount(value) {
  if (value < 0.1) return 'under 0.1';
  return value.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

const METRICS = [
  ['energyWasteKwh', 'Energy', 'kWh'],
  ['carbonWasteKg', 'Carbon', 'kg CO2e'],
  ['waterWasteLiters', 'Water', 'L'],
  ['carMilesEquivalent', 'Equivalent car travel', 'miles'],
];

/**
 * Monthly figures for a set of entries, as [label, text] rows. Installs belong
 * to the package, not to each dependency, so they are shown only for a single
 * package and never added up.
 */
export function impactRows(entries, { installs = true } = {}) {
  const impacts = entries.map((entry) => entry.impact).filter(Boolean);
  const rows = [];

  const downloads = impacts
    .map((impact) => positive(impact.monthlyDownloads))
    .filter((value) => value !== undefined);
  if (installs && downloads.length > 0) {
    rows.push(['Installs', Math.max(...downloads).toLocaleString('en-US')]);
  }

  for (const [key, label, unit] of METRICS) {
    const values = impacts
      .map((impact) => positive(impact[key]))
      .filter((value) => value !== undefined);
    if (values.length === 0) continue;
    const sum = values.reduce((total, value) => total + value, 0);
    rows.push([label, `${formatAmount(sum)} ${unit}`]);
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/**
 * A table of unused entries that fits in `budget` characters. The type and size
 * columns appear only when some entry has them.
 */
export function dependencyTable(entries, budget = MAX_OUTPUT) {
  const columns = [['Package', (entry) => code(entry.name)]];
  if (entries.some((entry) => entry.type)) {
    columns.push(['Type', (entry) => entry.type ?? '']);
  }
  if (entries.some((entry) => entry.size)) {
    columns.push(['Unpacked size', (entry) => formatBytes(entry.size) ?? '']);
  }

  const row = (cells) => `| ${cells.join(' | ')} |`;
  const lines = [
    row(columns.map(([title]) => title)),
    row(columns.map(() => '---')),
  ];
  let length = lines.join('\n').length;
  let shown = 0;

  for (const entry of entries) {
    const line = row(columns.map(([, cell]) => cell(entry)));
    // Leave room for the "not shown" line below.
    if (length + line.length + 1 > budget - 100) break;
    lines.push(line);
    length += line.length + 1;
    shown += 1;
  }

  if (shown < entries.length) {
    lines.push('', `${entries.length - shown} more not shown.`);
  }

  return lines.join('\n');
}
