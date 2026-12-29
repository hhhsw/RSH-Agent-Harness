import { ToolExecutionError } from '@ah/core';
import type { WorkspacePolicy } from '@ah/workspace';
import type { ResearchEvidenceStore } from './evidence-store';
import type {
  ResearchCitation, ResearchClaimInput, ResearchDependency, ResearchSourceIssue, ResearchSourceVersion,
} from './evidence-types';
import { observeReport, reportPath } from './report-reader';
import { exactDifference, findReportMeasurement, type ResearchMeasurement } from './report-table';

const conditionFields = ['unit', 'dataset', 'datasetVersion', 'split', 'setting'] as const;

export interface ResearchComparisonInput {
  readonly leftPath: string;
  readonly rightPath: string;
  readonly metric: string;
}

type ReportIssue = ResearchSourceIssue | 'metric-missing' | 'metric-ambiguous' | 'invalid-measurement';
type ReportCheck =
  | { readonly path: string; readonly status: 'verified'; readonly measurement: ResearchMeasurement;
      readonly citation: ResearchCitation; readonly claimId: string }
  | { readonly path: string; readonly status: 'unavailable'; readonly issue: ReportIssue };

export type ResearchComparisonOutcome =
  | { readonly kind: 'ranked'; readonly higher: 'left' | 'right'; readonly difference: string;
      readonly unit: 'percentage points' | 'ratio'; readonly claimId: string }
  | { readonly kind: 'tie'; readonly claimId: string }
  | { readonly kind: 'incomparable'; readonly differences: readonly (typeof conditionFields[number])[];
      readonly reason: 'conditions-differ' | 'identical-content' | 'ranking-rule-unavailable'; readonly claimId: string }
  | { readonly kind: 'unavailable' };

export interface ResearchCheck {
  readonly id: string;
  readonly required: boolean;
  readonly status: 'passed' | 'failed' | 'unknown';
  readonly observation: string;
  readonly refs: readonly string[];
}

export interface ResearchComparisonResult {
  readonly status: 'complete' | 'partial' | 'blocked';
  readonly metric: string;
  readonly reports: readonly [ReportCheck, ReportCheck];
  readonly outcome: ResearchComparisonOutcome;
  readonly claimIds: readonly string[];
  readonly checks: readonly ResearchCheck[];
}

export interface ResearchSourceRefresh {
  readonly versions: readonly ResearchSourceVersion[];
  readonly invalidatedClaimIds: readonly string[];
  readonly pendingDependencies: readonly ResearchDependency[];
}

interface PreparedMeasurement {
  readonly path: string;
  readonly measurement: ResearchMeasurement;
  readonly claim: ResearchClaimInput;
  readonly sha256: string;
}

interface PreparedComparison {
  readonly detail: Omit<Extract<ResearchComparisonOutcome, { kind: 'ranked' }>, 'claimId'>
    | { readonly kind: 'tie' }
    | Omit<Extract<ResearchComparisonOutcome, { kind: 'incomparable' }>, 'claimId'>;
  readonly text: string;
}

const issueText: Record<ReportIssue, string> = {
  missing: 'Report does not exist',
  unreadable: 'Report is unreadable or outside the supported text limits',
  'changed-during-read': 'Report changed while it was being read',
  'metric-missing': 'The requested metric was not found in a report table',
  'metric-ambiguous': 'The report has multiple rows for the requested metric',
  'invalid-measurement': 'The metric row is missing conditions or has an invalid numeric value',
};

// 只有两份来源的实验条件一致且摘要不同，才进入支持指标的精确数值比较。
function prepareComparison(left: PreparedMeasurement, right: PreparedMeasurement, metric: string): PreparedComparison {
  const differences = conditionFields.filter(field => left.measurement[field] !== right.measurement[field]);
  if (differences.length) return {
    detail: { kind: 'incomparable', differences, reason: 'conditions-differ' },
    text: `${left.path} and ${right.path} have different ${differences.join(', ')} for ${metric}. No ranking is supported.`,
  };
  if (left.sha256 === right.sha256) return {
    detail: { kind: 'incomparable', differences, reason: 'identical-content' },
    text: `${left.path} and ${right.path} contain identical report content. No independent ranking is supported.`,
  };
  if (metric !== 'accuracy' || !['%', 'ratio'].includes(left.measurement.unit)) return {
    detail: { kind: 'incomparable', differences, reason: 'ranking-rule-unavailable' },
    text: `A ranking rule is unavailable for ${metric} measured in ${left.measurement.unit}.`,
  };
  const { order, absolute } = exactDifference(left.measurement.value, right.measurement.value);
  if (order === 0) return {
    detail: { kind: 'tie' },
    text: `${left.path} and ${right.path} report equal accuracy under the listed conditions.`,
  };
  const higher = order > 0 ? 'left' : 'right';
  const unit = left.measurement.unit === '%' ? 'percentage points' : 'ratio';
  const highest = higher === 'left' ? left.path : right.path;
  const lowest = higher === 'left' ? right.path : left.path;
  return {
    detail: { kind: 'ranked', higher, difference: absolute, unit },
    text: `${highest} reports higher accuracy than ${lowest} by ${absolute} ${unit} under the listed conditions.`,
  };
}

export class LocalResearchEvidence {
  constructor(readonly policy: WorkspacePolicy, readonly store: ResearchEvidenceStore) {
    if (policy.root !== store.workspaceRoot) throw new Error('Research database and workspace policy differ');
  }

  /** Recheck source heads before admitting previously supported claims to current context. */
  async refreshSources(signal: AbortSignal): Promise<ResearchSourceRefresh> {
    const heads = this.store.currentVersions();
    const observations = [];
    for (const version of heads) {
      observations.push(await observeReport(this.policy, version.path, version.id, signal));
    }
    signal.throwIfAborted();
    const versions = this.store.recordObservations(observations);
    return {
      versions,
      invalidatedClaimIds: this.store.invalidClaimIds(),
      pendingDependencies: this.store.pendingDependencies(),
    };
  }

  async compareReports(input: ResearchComparisonInput, signal: AbortSignal): Promise<ResearchComparisonResult> {
    const leftPath = reportPath(this.policy, input.leftPath);
    const rightPath = reportPath(this.policy, input.rightPath);
    const metric = input.metric.trim().toLowerCase();
    if (leftPath === rightPath || !metric || metric.length > 120 || /[\x00-\x1f\x7f]/u.test(metric)) {
      throw new ToolExecutionError('RESEARCH_COMPARISON_INPUT', 'Choose two distinct report paths and a metric');
    }
    const observe = (path: string) => observeReport(this.policy, path, this.store.currentVersion(path)?.id, signal);
    const observations = await Promise.all([observe(leftPath), observe(rightPath)]);
    signal.throwIfAborted();
    const versions = this.store.recordObservations(observations);
    const prepare = (index: number): PreparedMeasurement | Extract<ReportCheck, { status: 'unavailable' }> => {
      const { path, content } = observations[index];
      if ('issue' in content) return { path, status: 'unavailable', issue: content.issue };
      const result = findReportMeasurement(content.text, metric);
      if ('issue' in result) return { path, status: 'unavailable', issue: result.issue };
      const { measurement, location } = result;
      const { value, unit, dataset, datasetVersion, split, setting } = measurement;
      return {
        path, measurement, sha256: content.sha256,
        claim: {
          text: `${path} reports ${measurement.metric} of ${value} ${unit} on ${dataset} version ${datasetVersion}, ${split}, ${setting}.`,
          links: [{ relation: 'supports', citation: { versionId: versions[index].id, location } }],
        },
      };
    };
    const left = prepare(0);
    const right = prepare(1);
    const prepared = 'claim' in left && 'claim' in right ? prepareComparison(left, right, metric) : undefined;
    // 单份报告的观测可独立形成主张；比较主张同时绑定两份原始引用。
    const inputs = [left, right].flatMap(report => 'claim' in report ? [report.claim] : []);
    if (prepared) inputs.push({ text: prepared.text, links: inputs.flatMap(input => input.links) });
    const claims = inputs.length ? [...this.store.recordClaims(inputs)] : [];
    const supplied = claims.map(claim => claim.id);
    const toReport = (report: typeof left): ReportCheck => {
      if ('status' in report) return report;
      const claim = claims.shift()!;
      return {
        path: report.path, status: 'verified', measurement: report.measurement,
        citation: claim.links[0].citation, claimId: claim.id,
      };
    };
    const reports = [toReport(left), toReport(right)] as const;
    const checks: ResearchCheck[] = reports.map((report, index) => report.status === 'verified' ? {
      id: index === 0 ? 'left-report' : 'right-report', required: true, status: 'passed',
      observation: 'Exact table row, reported value, unit and conditions verified',
      refs: [report.claimId, report.citation.id],
    } : {
      id: index === 0 ? 'left-report' : 'right-report', required: true,
      status: ['metric-ambiguous', 'invalid-measurement'].includes(report.issue) ? 'failed' : 'unknown',
      observation: issueText[report.issue], refs: [],
    });
    let outcome: ResearchComparisonOutcome = { kind: 'unavailable' };
    if (prepared) {
      const claim = claims[0];
      outcome = { ...prepared.detail, claimId: claim.id };
      checks.push({
        id: 'compare-conditions', required: true, status: 'passed', observation: prepared.text,
        refs: [claim.id, ...claim.links.map(link => link.citation.id)],
      });
    } else {
      checks.push({
        id: 'compare-conditions', required: true, status: 'unknown',
        observation: 'Both measurements are required to compare the reports', refs: [],
      });
    }
    return {
      status: prepared ? 'complete' : supplied.length ? 'partial' : 'blocked',
      metric, reports, outcome, claimIds: supplied, checks,
    };
  }
}
