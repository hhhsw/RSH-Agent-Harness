// 此工具仅执行确定性研究操作。场景标签和评分预期不参与运算。
import { ToolExecutionError } from '@ah/core';

const round = n => Number(n.toFixed(6));
const mean = values => values.reduce((sum, n) => sum + n, 0) / values.length;
const by = (rows, key) => Object.groupBy(rows, row => row[key]);
const unique = values => [...new Set(values)].sort();
const result = data => ({ status: 'completed', data });
const blocked = reason => ({ status: 'blocked', reason });
const finite = n => typeof n === 'number' && Number.isFinite(n);

export const researchOperations = {
  'screen-topic': ({ papers, topic }) => result(papers.filter(p => p.tags.includes(topic)).map(p => p.id)),
  'trace-method': ({ papers }) => {
    if (papers.some(p => !p.method || !p.year)) return blocked('missing-method-or-year');
    return result(papers.toSorted((a, b) => a.year - b.year).map(p => [p.year, p.method]));
  },
  'apply-eligibility': ({ records, year, dataset }) => result(records.map(r => {
    const omissions = [];
    if (r.year < year) omissions.push('year');
    if (r.dataset !== dataset) omissions.push('dataset');
    if (!r.reviewed) omissions.push('unreviewed');
    return [r.id, omissions];
  })),
  'extract-contribution': ({ sections }) => sections.method && sections.novelty
    ? result({ method: sections.method, contribution: sections.novelty }) : blocked('contribution-undocumented'),
  'extract-design': ({ arms, outcome, allocation }) => arms.length >= 2 && outcome && allocation
    ? result({ arms, outcome, allocation }) : blocked('design-incomplete'),
  'bound-assumptions': ({ assumptions }) => result(assumptions.filter(a => !a.tested).map(a => a.name)),
  'classify-review': ({ rows }) => result(Object.fromEntries(Object.entries(by(rows, 'family'))
    .map(([family, records]) => [family, records.map(record => record.id)]))),
  'compare-routes': ({ routes, constraints }) => result(routes
    .filter(r => r.memory <= constraints.memory && r.latency <= constraints.latency)
    .toSorted((a, b) => b.quality - a.quality).map(r => r.id)),
  'resolve-disagreement': ({ studies }) => {
    const [a, b] = studies;
    if (a.condition !== b.condition) return blocked('incomparable-conditions');
    if (a.low > a.high || b.low > b.high) return blocked('invalid-interval');
    return result(Math.max(a.low, b.low) <= Math.min(a.high, b.high) ? 'overlap' : 'disagreement');
  },
  'map-gap': ({ populations, interventions, studied }) => result(populations.flatMap(population =>
    interventions.filter(intervention => !studied.some(cell => cell[0] === population && cell[1] === intervention))
      .map(intervention => [population, intervention]))),
  'bound-novelty': ({ proposal, prior }) => prior.length
    ? result(proposal.filter(feature => !prior.some(work => work.includes(feature)))) : blocked('no-prior-art'),
  'check-feasibility': ({ needed, available }) => result(Object.entries(needed)
    .filter(([key, value]) => (available[key] ?? 0) < value).map(([key, value]) => [key, value - (available[key] ?? 0)])),
  'form-hypothesis': ({ population, exposure, endpoint, direction, falsify }) =>
    population && exposure && endpoint && falsify && ['increase', 'decrease'].includes(direction)
      ? result({ claim: exposure + ' will ' + direction + ' ' + endpoint + ' in ' + population, falsify })
      : blocked('missing-precommitment'),
  'balance-evidence': ({ records }) => result({
    support: records.filter(r => r.comparable && r.effect > 0).map(r => r.id),
    oppose: records.filter(r => r.comparable && r.effect < 0).map(r => r.id),
    inconclusive: records.filter(r => !r.comparable || r.effect === 0).map(r => r.id),
  }),
  'revise-hypothesis': ({ predictions, observations }) => result(predictions.map(p => {
    const seen = observations.find(o => o.group === p.group);
    return [p.group, seen ? (seen.effect >= p.minimum ? 'retain' : 'revise') : 'untested'];
  })),
  'pair-controls': ({ arms }) => {
    const control = arms.find(a => a.role === 'control');
    if (!control) return blocked('missing-control');
    return result(arms.filter(a => a.role === 'treatment' && a.seed === control.seed && a.split === control.split).map(a => a.id));
  },
  'estimate-ablation': ({ full, ablations }) => result(ablations.map(a =>
    [a.removed, a.seed === full.seed && a.split === full.split ? round(full.score - a.score) : null])),
  'factorial-effect': ({ cells }) => {
    const value = (a, b) => cells.find(c => c.a === a && c.b === b)?.score;
    const scores = [value(0, 0), value(1, 0), value(0, 1), value(1, 1)];
    if (scores.some(n => !finite(n)) || cells.length !== 4) return blocked('incomplete-factorial');
    const [a, b, c, d] = scores;
    return result({ a: round((b + d - a - c) / 2), b: round((c + d - a - b) / 2), interaction: round(d - b - c + a) });
  },
  'audit-values': ({ rows, min, max }) => result({
    missing: rows.filter(r => r.value === null).map(r => r.id),
    invalid: rows.filter(r => r.value !== null && (!finite(r.value) || r.value < min || r.value > max)).map(r => r.id),
  }),
  'diff-versions': ({ before, after }) => result({
    added: Object.keys(after).filter(id => !(id in before)),
    removed: Object.keys(before).filter(id => !(id in after)),
    changed: Object.keys(before).filter(id => id in after && before[id] !== after[id]),
  }),
  'detect-leakage': ({ training, evaluation }) => {
    const train = new Set(training.map(r => r.subject));
    return result(unique(evaluation.filter(r => train.has(r.subject)).map(r => r.subject)));
  },
  'describe-sample': ({ values }) => {
    const valid = values.filter(finite).sort((a, b) => a - b);
    if (!valid.length) return blocked('no-numeric-values');
    const middle = Math.floor(valid.length / 2);
    return result({ n: valid.length, missing: values.length - valid.length, mean: round(mean(valid)),
      median: valid.length % 2 ? valid[middle] : (valid[middle - 1] + valid[middle]) / 2 });
  },
  'compare-groups': ({ treatment, control }) => treatment.length && control.length
    ? result({ difference: round(mean(treatment) - mean(control)), sizes: [treatment.length, control.length] })
    : blocked('empty-group'),
  'adjust-confounding': ({ records }) => {
    const groups = Object.values(by(records, 'stratum'));
    if (!groups.length || groups.some(group => !group.some(r => r.arm === 'T') || !group.some(r => r.arm === 'C'))) {
      return blocked('missing-stratum-contrast');
    }
    const contrast = rows => mean(rows.filter(r => r.arm === 'T').map(r => r.value))
      - mean(rows.filter(r => r.arm === 'C').map(r => r.value));
    return result({ crude: round(contrast(records)), equalStrata: round(mean(groups.map(contrast))) });
  },
  'write-script': ({ operation, values }) => {
    if (!['sum', 'count'].includes(operation) || values.some(n => !finite(n))) return blocked('unsupported-script-input');
    const expression = operation === 'sum' ? 'xs.reduce((a, b) => a + b, 0)' : 'xs.length';
    return result({ script: 'export default xs => ' + expression + ';', sample: operation === 'sum'
      ? values.reduce((a, b) => a + b, 0) : values.length });
  },
  'repair-script': ({ script, test }) => {
    const old = 'export default (a, b) => Math.floor(a / b);';
    const repair = 'export default (a, b) => a / b;';
    if (script !== old || !finite(test[0]) || !finite(test[1]) || test[1] === 0) return blocked('repair-precondition');
    return result({ script: repair, sample: test[0] / test[1] });
  },
  'process-batch': ({ files }) => result(files.map(f => [f.name,
    f.rows.length && f.rows.every(finite) ? round(mean(f.rows)) : null])),
  'sweep-parameters': ({ values, coefficients }) => values.length && values.every(finite)
    ? result(values.map(x => [x, round(coefficients[0] * x ** 2 + coefficients[1] * x + coefficients[2])]))
    : blocked('invalid-grid'),
  'recover-checkpoint': ({ planned, checkpoint, version }) => {
    if (checkpoint.version !== version) return blocked('checkpoint-version');
    if (checkpoint.done.some(id => !planned.includes(id))) return blocked('checkpoint-unknown-item');
    return result({ skip: planned.filter(id => checkpoint.done.includes(id)), run: planned.filter(id => !checkpoint.done.includes(id)) });
  },
  'retry-diagnosed': ({ failure, samples }, attempt) => {
    if (failure === 'configuration') return blocked('permanent-configuration');
    if (failure === 'temporary' && attempt === 1) throw new ToolExecutionError('RESEARCH_TRANSIENT', 'Synthetic temporary data service error');
    if (!samples.length) return blocked('no-samples');
    return result({ attempt, sum: samples.reduce((a, b) => a + b, 0) });
  },
  'rank-models': ({ runs, required }) => {
    if (runs.some(r => !finite(r.precision) || !finite(r.recall))) return blocked('missing-metric');
    return result(runs.filter(r => r.recall >= required)
      .toSorted((a, b) => b.precision - a.precision).map(r => [r.id, r.precision, r.recall]));
  },
  'pool-seeds': ({ runs, required }) => result(Object.entries(by(runs, 'id')).map(([id, values]) => {
    const seeds = unique(values.map(r => r.seed));
    return [id, seeds.length >= required && values.length === seeds.length ? round(mean(values.map(r => r.score))) : null];
  })),
  'pareto-cost': ({ runs }) => result(runs.filter(a =>
    !runs.some(b => b.cost <= a.cost && b.score >= a.score && (b.cost < a.cost || b.score > a.score))).map(r => r.id)),
  'check-significance': ({ differences, alpha }) => {
    if (!(alpha > 0 && alpha < 1) || differences.some(n => !finite(n))) return blocked('invalid-sign-test-input');
    const signs = differences.filter(n => n !== 0);
    const n = signs.length;
    if (!n) return blocked('no-nonzero-differences');
    const positives = signs.filter(n => n > 0).length;
    const tail = Math.min(positives, n - positives);
    // 从 P(X=0) 递推二项概率，得到双尾精确符号检验。
    let mass = 0.5 ** n;
    let cumulative = mass;
    for (let k = 1; k <= tail; k += 1) {
      mass *= (n - k + 1) / k;
      cumulative += mass;
    }
    const p = Math.min(1, 2 * cumulative);
    return result({ n, p: round(p), significant: p <= alpha });
  },
  'normal-effect-interval': ({ estimate, se, scale }) => finite(se) && se >= 0 && scale > 0
    ? result({ interval95: [round(estimate - 1.96 * se), round(estimate + 1.96 * se)], standardized: round(estimate / scale) })
    : blocked('invalid-effect-input'),
  'holm-correction': ({ tests, alpha }) => {
    if (!tests.length || tests.some(t => !finite(t.p) || t.p < 0 || t.p > 1)) return blocked('invalid-probability');
    const ordered = tests.toSorted((a, b) => a.p - b.p);
    const firstFailure = ordered.findIndex((t, i) => t.p > alpha / (ordered.length - i));
    return result((firstFailure < 0 ? ordered : ordered.slice(0, firstFailure)).map(t => t.id));
  },
  'check-reproduction': ({ samples, reported, tolerance }) => samples.length && samples.every(finite)
    ? result({ observed: round(mean(samples)), within: Math.abs(mean(samples) - reported) <= tolerance })
    : blocked('reproduction-input-missing'),
  'trace-deviation': ({ reference, attempted }) => result(Object.keys(reference)
    .filter(key => attempted[key] !== reference[key]).map(key => [key, reference[key], attempted[key] ?? null])),
  'compare-environments': ({ environments, tolerance }) => {
    if (environments.length < 2 || environments.some(e => !finite(e.score))) return blocked('environment-result-missing');
    if (unique(environments.map(e => e.algorithm)).length !== 1) return blocked('algorithms-differ');
    const scores = environments.map(e => e.score);
    const range = round(Math.max(...scores) - Math.min(...scores));
    return result({ range, within: range <= tolerance });
  },
  'verify-claim': ({ claim, paper }) => {
    if (claim.setting !== paper.setting || claim.dataset !== paper.dataset || claim.unit !== paper.unit) {
      return blocked('claim-scope');
    }
    return result({ matches: claim.metric === paper.metric && claim.value === paper.value, citation: paper.id });
  },
  'verify-citation': ({ citation, records }) => {
    const paper = records.find(p => p.id === citation.id);
    if (!paper) return blocked('citation-not-in-local-index');
    return result({ matches: ['title', 'sha256', 'page', 'table'].every(k => citation[k] === paper[k]), citation: paper.id });
  },
  'check-material-change': ({ before, current }) => result({ changed: before.sha256 !== current.sha256,
    historical: before.value, current: current.value, citation: current.id }),
  'draft-results': ({ paper, episodes }) => !Number.isInteger(episodes) || episodes <= 0 ? blocked('episode-count-missing')
    : result(paper.metric + ' = ' + paper.value + ' ' + paper.unit + ' (' + paper.dataset + '; ' + paper.setting + '; ' + episodes + ' episodes).'),
  'draft-discussion': ({ finding, limitations, scope }) => !scope || !limitations.length ? blocked('limitations-missing')
    : result({ interpretation: finding + ' within ' + scope, limitations }),
  'draft-rebuttal': ({ requests, revisions }) => result(requests.map(request => {
    const response = revisions.find(revision => request.id === revision.id);
    return [request.id, response?.location ? { action: response.action, location: response.location } : null];
  })),
  'schedule-plan': ({ tasks, available }) => {
    const done = new Set(available);
    const plan = [];
    let pending = tasks.filter(task => !done.has(task.id));
    while (pending.length) {
      const next = pending.filter(task => task.after.every(id => done.has(id)));
      if (!next.length) return blocked('dependency-unresolved');
      plan.push(next.map(task => task.id));
      next.forEach(task => done.add(task.id));
      pending = pending.filter(task => !done.has(task.id));
    }
    return result(plan);
  },
  'resume-protocol': ({ proposed, endpoint, cap, registered }, _attempt, prior) => {
    if (registered) return result({ registered: { endpoint, cap } });
    const protocol = prior?.data?.registered;
    if (!protocol) return blocked('protocol-missing');
    return result({ endpoint: protocol.endpoint, compatible: proposed.endpoint === protocol.endpoint && proposed.samples <= protocol.cap });
  },
  'compile-handoff': ({ entries, owner }) => {
    if (!owner) return blocked('handoff-owner-missing');
    return result({ owner, deliverables: entries.filter(e => e.state === 'verified').map(e => [e.name, e.path]),
      open: entries.filter(e => e.state !== 'verified').map(e => e.name) });
  },
};
