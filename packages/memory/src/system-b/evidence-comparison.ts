import { digestOf } from '../provider';
import { csvRows, makeSystemBFragmentSource } from './fragments';
import { validDigest, validId } from './governance';
import type { SystemBResearchConditions, SystemBSource } from './types';

/** The trusted host maps columns and pins authorized inputs for each version role. */
export interface SystemBGroupedComparisonMapping {
  readonly currentSourceId: string;
  readonly currentSourceVersion?: string;
  readonly historicalSourceId?: string;
  readonly historicalSourceVersion?: string;
  readonly policy: {
    readonly sourceId: string;
    readonly version?: string;
    readonly metricField: string;
    readonly unitField: string;
    readonly eligibilityField: string;
    /** Exact supported wording for including every row with an adjudicated label. */
    readonly eligibilityText: string;
  };
  readonly dataset: string;
  readonly split: string;
  readonly rowIdColumn: string;
  readonly labelColumn: string;
  readonly candidateColumns: readonly [string, string];
  readonly candidateNames?: readonly [string, string];
  readonly validLabels: readonly string[];
}

const mappingKeys = new Set([
  'currentSourceId', 'currentSourceVersion', 'historicalSourceId', 'historicalSourceVersion', 'policy', 'dataset',
  'split', 'rowIdColumn', 'labelColumn', 'candidateColumns', 'candidateNames', 'validLabels',
]);
const policyKeys = new Set(['sourceId', 'version', 'metricField', 'unitField', 'eligibilityField', 'eligibilityText']);
const adjudicatedLabelPolicies = new Set<unknown>([
  'all rows with adjudicated label',
  'All samples with an adjudicated label',
]);
const maxSourceBytes = 128_000;
const unknownScope = /^(?:unknown|unspecified|unreported|n\/?a|none|null|未知|未说明|未报告)$/iu;

function onlyKeys(value: unknown, keys: ReadonlySet<string>): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.keys(value).every(key => keys.has(key));
}

function fieldName(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.trim() === value
    && Buffer.byteLength(value) <= 80 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function distinctFields(value: unknown, min: number, max: number): value is string[] {
  return Array.isArray(value) && value.length >= min && value.length <= max
    && [...value].every(fieldName) && new Set(value).size === value.length;
}

export function validGroupedComparisonMapping(value: unknown): value is SystemBGroupedComparisonMapping {
  if (!onlyKeys(value, mappingKeys) || !onlyKeys(value.policy, policyKeys)) return false;
  const { currentSourceId, historicalSourceId, policy, rowIdColumn, labelColumn, candidateColumns } = value;
  const sourceIds = historicalSourceId === undefined
    ? [currentSourceId, policy.sourceId] : [currentSourceId, historicalSourceId, policy.sourceId];
  return sourceIds.every(validId) && new Set(sourceIds).size === sourceIds.length
    && (value.currentSourceVersion === undefined || validDigest(value.currentSourceVersion))
    && (value.historicalSourceVersion === undefined
      || historicalSourceId !== undefined && validDigest(value.historicalSourceVersion))
    && (policy.version === undefined || validDigest(policy.version))
    && distinctFields([policy.metricField, policy.unitField, policy.eligibilityField], 3, 3)
    && adjudicatedLabelPolicies.has(policy.eligibilityText)
    && distinctFields(candidateColumns, 2, 2)
    && distinctFields([rowIdColumn, labelColumn, ...candidateColumns], 4, 4)
    && (value.candidateNames === undefined || distinctFields(value.candidateNames, 2, 2))
    && distinctFields(value.validLabels, 1, 64)
    && fieldName(value.dataset) && !unknownScope.test(value.dataset)
    && fieldName(value.split) && !unknownScope.test(value.split);
}

function sourceAt(sources: ReadonlyMap<string, SystemBSource>, id: string, version?: string) {
  const source = sources.get(id);
  return source?.id === id && !source.fragment && typeof source.text === 'string'
    && Buffer.byteLength(source.text) <= maxSourceBytes && !source.text.includes('\0')
    && (version === undefined || source.version === version) && source.version === digestOf(source.text)
    ? source : undefined;
}

function groupedPolicy(source: SystemBSource, mapping: SystemBGroupedComparisonMapping['policy']) {
  const fields = [mapping.metricField, mapping.unitField, mapping.eligibilityField];
  // The supported policy is complete only when it consists of these three fields.
  // Extra fields could constrain eligibility in ways this verifier cannot interpret.
  try {
    if (!onlyKeys(JSON.parse(source.text), new Set(fields))) return;
  } catch {
    return;
  }
  // Fragment lookup also rejects duplicate keys that JSON.parse alone would discard.
  const [metric, unit, eligibility] = fields.map(field => {
    const pointer = '/' + field.replaceAll('~', '~0').replaceAll('/', '~1');
    return makeSystemBFragmentSource(source, { kind: 'json-pointer', pointer })?.text;
  });
  if (eligibility !== mapping.eligibilityText || !adjudicatedLabelPolicies.has(eligibility)) return;
  if (metric === 'accuracy' && (unit === 'fraction' || unit === 'percent')) return { metric, unit };
  if (metric === 'count' && unit === 'count') return { metric, unit };
}

function groupedScores(source: SystemBSource, mapping: SystemBGroupedComparisonMapping) {
  const [header, ...rows] = csvRows(source.text);
  if (!header || header.some(name => !name.trim()) || new Set(header).size !== header.length) return;
  const [idIndex, labelIndex, firstIndex, secondIndex] =
    [mapping.rowIdColumn, mapping.labelColumn, ...mapping.candidateColumns].map(name => header.indexOf(name));
  if ([idIndex, labelIndex, firstIndex, secondIndex].includes(-1)) return;

  const labels = new Set(mapping.validLabels);
  const predictions = new Map<string, readonly [string, string]>();
  const counts = [0, 0] as [number, number];
  let eligibleRows = 0;
  for (const row of rows) {
    if (row.length !== header.length) return;
    const id = row[idIndex];
    const label = row[labelIndex];
    const first = row[firstIndex];
    const second = row[secondIndex];
    if (!id.trim() || predictions.has(id) || !labels.has(first) || !labels.has(second)
      || (label !== '' && !labels.has(label))) return;
    predictions.set(id, [first, second]);
    if (label === '') continue;
    eligibleRows++;
    if (first === label) counts[0]++;
    if (second === label) counts[1]++;
  }
  if (!eligibleRows) return;
  return { eligibleRows, counts, predictions };
}

type Scores = NonNullable<ReturnType<typeof groupedScores>>;

function samePredictions(left: Scores, right: Scores): boolean {
  if (left.predictions.size !== right.predictions.size) return false;
  return [...left.predictions].every(([id, [first, second]]) => {
    const other = right.predictions.get(id);
    return other?.[0] === first && other[1] === second;
  });
}

function winner({ counts: [first, second] }: Scores, names: readonly [string, string]): string | null {
  if (first === second) return null;
  return first > second ? names[0] : names[1];
}

function displayWinner(name: string | null): string {
  return name === null ? 'tie' : JSON.stringify(name);
}

export function verifyGroupedComparison(mapping: SystemBGroupedComparisonMapping,
  sources: ReadonlyMap<string, SystemBSource>, role: 'current' | 'historical'):
  { text: string; research: SystemBResearchConditions; sourceIds: string[] } | undefined {
  if (!validGroupedComparisonMapping(mapping) || (role !== 'historical' && role !== 'current')) return;
  const policy = sourceAt(sources, mapping.policy.sourceId, mapping.policy.version);
  if (!policy) return;
  const conditions = groupedPolicy(policy, mapping.policy);
  if (!conditions) return;
  const { metric, unit } = conditions;

  const historical = mapping.historicalSourceId === undefined ? undefined
    : sourceAt(sources, mapping.historicalSourceId, mapping.historicalSourceVersion);
  if (mapping.historicalSourceId !== undefined && !historical) return;
  const source = role === 'historical' ? historical
    : sourceAt(sources, mapping.currentSourceId, mapping.currentSourceVersion);
  const scores = source && groupedScores(source, mapping);
  if (!source || !scores) return;
  const names = mapping.candidateNames ?? mapping.candidateColumns;
  const preferred = winner(scores, names);
  const sourceIds = [policy.id, source.id];
  let revision = '';
  if (role === 'current' && historical) {
    const previous = groupedScores(historical, mapping);
    if (!previous || !samePredictions(previous, scores)) return;
    const previousPreferred = winner(previous, names);
    revision = `; previousPreferred=${displayWinner(previousPreferred)}; withdrawn=${previousPreferred !== preferred}`;
    sourceIds.push(historical.id);
  }

  const values = Object.fromEntries(names.map((name, index) => {
    const count = scores.counts[index];
    return [name, metric === 'count' ? count : count * (unit === 'percent' ? 100 : 1) / scores.eligibleRows];
  }));
  const measure = metric === 'count' ? 'count of correct predictions' : metric;
  return {
    text: `Verified ${role} grouped ${measure} (${unit}) for ${JSON.stringify(mapping.dataset)} / ${JSON.stringify(mapping.split)}. `
      + `Eligible adjudicated rows=${scores.eligibleRows}; values=${JSON.stringify(values)}; preferred=${displayWinner(preferred)}${revision}.`,
    research: {
      subject: [...names].sort().join(' vs '), metric, dataset: mapping.dataset, split: mapping.split,
      datasetVersion: source.version, unit, method: 'adjudicated-label comparison',
    },
    sourceIds,
  };
}
