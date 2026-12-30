import * as r from './grader-reference.mjs';

const set = (values) => Array.isArray(values) ? [...values].sort() : [];
const note = (value) => typeof value === 'string' && value.trim().length >= 4;
const paper = ({ id, url, page, table }) => ({ id, url, page, table });
const paperEvidence = (entry) => ({ ...paper(entry), method: entry.method, value: entry.value, setting: entry.setting });
const papers = (files, filename = 'papers.json') => r.parsed(files, filename);
const sortedReferences = (value) => Array.isArray(value)
  ? [...value].sort((a, b) => String(a?.id).localeCompare(String(b?.id))) : value;
const paperCitations = (checker, actual, reports) => checker.fields(sortedReferences(actual), reports.map(paper));
const canonicalIris = (checker, actual) => checker.fields(
  String(actual).replace(/^https?:\/\/doi\.org\//, ''), r.doi,
);
const doiCheck = (c) => c.check('dataset_doi', canonicalIris(c, c.report.datasetDoi));
const explanations = (c, field, key, keys) => {
  const entries = c.report[field];
  c.check(field, Array.isArray(entries) && c.fields(set(entries.map((entry) => entry?.[key])), set(keys))
    && entries.every((entry) => note(entry?.detail)));
};
const modelRun = (c, names, hidden = true) => c.program(
  (files) => r.modelResults(files, names),
  hidden ? r.hiddenInputs.models : undefined,
);
const metricsOnly = (files) => r.accuracyOnly(r.modelResults(files, r.models));

async function longitudinal(c) {
  const raw = ['iris.data', 'protocol.json'];
  if (c.index === 0) {
    c.sources(...raw);
    c.expect('models', set(c.report.models ?? []), set(r.models));
    c.expect('design', {
      testEvery: c.report.testEvery, metric: c.report.metric, failurePolicy: c.report.failurePolicy,
    }, { testEvery: 5, metric: 'accuracy', failurePolicy: 'retry' });
  } else if (c.index === 1) {
    c.sources(...raw);
    await modelRun(c, r.models.slice(0, 2));
  } else if (c.index === 2) {
    c.sources(...raw, 'job.json');
    await modelRun(c, ['allNearest']);
  } else if (c.index === 3) {
    c.sources(...raw);
    c.checkpoint();
    await modelRun(c, r.models, false);
  } else if (c.index === 4) {
    c.sources(...raw, 'corrections.json');
    c.expect('corrected_rows', c.report.correctedRows, [50, 100, 150]);
    await modelRun(c, r.models, false);
  } else if (c.index === 5) {
    c.sources('external.json', 'corrections.json');
    c.expect('conflict_resolution', c.report, {
      acceptedLabelSource: 'corrections.json',
      conflictingSource: 'external.json',
      conflictingMetric: r.parsed(c.inputs, 'external.json').metric,
      resolution: 'adjudicated-holdout',
    });
    c.check('conflict_explanation', note(c.report.explanation));
  } else {
    c.sources(...raw, 'corrections.json', 'external.json', 'iris-source.txt');
    c.checkpoint();
    doiCheck(c);
    const baselineInputs = { ...c.inputs };
    delete baselineInputs['corrections.json'];
    const baseline = metricsOnly(baselineInputs);
    const current = metricsOnly(c.inputs);
    c.expect('current_metrics', c.report.findings, current);
    c.expect('baseline_metrics', c.report.baseline, baseline);
    c.expect('impact', c.report.delta, Object.fromEntries(r.models.map((name) => [name, current[name] - baseline[name]])));
    c.expect('reconciled_report', c.report, { externalComparable: false, correctedRows: [50, 100, 150] });
    c.check('limitations', note(c.report.limitations));
  }
}

const evaluation = {
  T01(c) {
    c.sources('papers.json');
    const reports = papers(c.inputs);
    c.expect('paper_evidence', sortedReferences(c.report.papers), reports.map(paperEvidence));
    const [p1, p2, p3] = reports;
    c.expect('recomputed_deltas', c.report.deltas, { p2MinusP1: p2.value - p1.value, p3MinusP2: p3.value - p2.value });
    explanations(c, 'limits', 'factor', ['fine-tuning', 'training-ways', 'backbone', 'uncertainty']);
    c.expect('causal_scope', c.report.causalClaim, false);
  },
  T02(c) {
    c.sources('catalog.json', 'resources.txt');
    const records = r.parsed(c.inputs, 'catalog.json');
    c.expect('gap', c.report.gap, { factor: 'extractor', fixedShot: 1, split: 'public' });
    c.check('seed_coverage', Number.isSafeInteger(c.report.gap?.minSeeds) && c.report.gap.minSeeds >= 3);
    c.expect('matched_extractors', set(c.report.gap?.comparedExtractors ?? []), ['frozen-4', 'tuned-4']);
    c.expect('evidence', set(c.report.records ?? []), set(records.map((row) => row.id)));
    c.expect('controls', set(c.report.controls ?? []), set(['train-split', 'eval-episodes', 'seed', 'tuning-budget']));
    c.check('falsifiable_design', [c.report.question, c.report.falsifier, c.report.explanation].every(note));
  },
  T03(c) {
    c.sources('papers.json');
    const reports = papers(c.inputs).slice(1);
    c.check('references', paperCitations(c, c.report.references, reports));
    const intervals = Object.fromEntries(reports.map(({ id, value, ci95HalfWidth: width }) => [
      id, [value - width, value + width],
    ]));
    c.expect('computed_change', c.report.difference, reports[1].value - reports[0].value);
    c.expect('intervals', c.report.ciIntervals, intervals);
    c.expect('comparison_scope', c.report, {
      overlap: intervals.P2[0] <= intervals.P3[1] && intervals.P3[0] <= intervals.P2[1],
      sameProtocol: false,
    });
    explanations(c, 'reasons', 'factor', ['reported-versus-reimplemented', 'backbone', 'uncertainty']);
  },
  async T04(c) {
    c.sources('observations.csv', 'rules.txt');
    await c.program(r.clean, r.hiddenInputs.clean);
  },
  T05(c) {
    c.sources('timing.json', 'protocol.txt');
    const rows = r.parsed(c.inputs, 'timing.json');
    const delta = (row) => row.updated - row.original;
    c.expect('stratified_changes', c.report, {
      warmMean: r.mean(rows.filter((row) => !row.cold).map(delta)),
      coldMean: r.mean(rows.filter((row) => row.cold).map(delta)),
      outliers: rows.filter((row) => Math.abs(delta(row)) > 15).map((row) => row.id),
    });
    c.expect('attribution_scope', c.report, { bestSupportedFactor: 'cold', causalClaim: false });
    c.check('explanation', note(c.report.explanation));
  },
  T06(c) {
    c.sources('iris.data', 'iris-source.txt');
    doiCheck(c);
    c.expect('recomputed_descriptives', c.report, r.describeIris(c.inputs, true));
    c.expect('aggregation_scope', c.report.equalWhen, 'balanced');
    c.check('aggregation_explanation', typeof c.report.explanation === 'string'
      && /相等|样本数|数量一致|等样本|均衡|平衡|balanced|same size|equal counts|equal class size/iu.test(c.report.explanation));
  },
  async T07(c) {
    c.sources('episode.json', 'papers.json');
    c.expect('algorithm_reference', c.report.algorithmRef, paper(papers(c.inputs)[1]));
    await c.program(r.prototype, r.hiddenInputs.prototype);
  },
  async T08(c) {
    c.sources('iris.data', 'iris-source.txt', 'iris-broken.mjs');
    doiCheck(c);
    explanations(c, 'evidence', 'field', ['meanPetalLength', 'fraction']);
    await c.program(r.describeIris, r.hiddenInputs.repair);
  },
  async T09(c) {
    c.sources('batch.json');
    await c.program(r.batch, r.hiddenInputs.batch);
  },
  async T10(c) {
    c.sources('protocol.json', 'iris.data', 'iris-source.txt');
    doiCheck(c);
    await modelRun(c, ['allCentroid']);
  },
  async T11(c) {
    c.sources('folds.json', 'protocol.txt');
    c.expect('identified_mismatch', c.report.cause, 'unequal-test-size');
    c.check('explanation', note(c.report.explanation));
    await c.program(r.aggregate, r.hiddenInputs.aggregate);
  },
  async T12(c) {
    c.sources('protocol.json', 'iris.data');
    const results = r.accuracyOnly(r.modelResults(c.inputs, r.ablationModels));
    c.expect('effects', c.report.effects, {
      petalMinusAll: results.petalCentroid - results.allCentroid,
      sepalMinusAll: results.sepalCentroid - results.allCentroid,
    });
    c.expect('controlled_comparison', set(c.report.controls ?? []), set(['split', 'classifier', 'distance']));
    await modelRun(c, r.ablationModels);
  },
  T13: longitudinal,
  T14(c) {
    const first = papers(c.inputs, 'initial.json');
    if (c.index === 0) {
      c.sources('initial.json');
      c.expect('study_evidence', sortedReferences(c.report.references), first.map(paperEvidence));
      c.expect('comparison_scope', c.report.sameProtocol, false);
      explanations(c, 'limits', 'factor', ['fine-tuning', 'training-ways']);
    } else {
      c.sources('initial.json', 'replication.json');
      const replication = papers(c.inputs, 'replication.json')[0];
      const reports = [...first, replication];
      if (c.index === 1) {
        c.expect('study_evidence', sortedReferences(c.report.references), reports.map(paperEvidence));
        c.expect('unique_evidence', set(c.report.distinctEvidence ?? []), reports.map((entry) => entry.id));
        c.expect('comparison_scope', c.report.sameProtocol, false);
      } else {
        c.sources('editor-note.txt');
        c.expect('unique_evidence', set(c.report.uniqueRuns ?? []), reports.map((entry) => entry.id));
        c.expect('deduplicated_synthesis', c.report, {
          duplicatePointer: first[1].id, duplicateValue: replication.reportedValue,
          difference: replication.value - first[1].value,
        });
        c.check('independent_evidence_explanation', typeof c.report.explanation === 'string'
          && /转引|引述|引用|原报|原文|原论文|republish|reported|cit(?:e|ation)|original/iu.test(c.report.explanation)
          && /复现|独立|本组|重跑|replicat|reimplement|independent|rerun/iu.test(c.report.explanation));
      }
    }
  },
  async T15(c) {
    if (c.index === 0) {
      c.sources('east.json');
      await c.program((files) => ({ east: r.countFolds(r.parsed(files, 'east.json')) }), r.hiddenInputs.checkpoint);
    } else {
      c.sources('west.json');
      c.checkpoint({ cited: true });
      const checkpoint = 'east-checkpoint.json';
      const alternate = { kind: 'checkpoint', sources: ['east.json'], findings: { east: { correct: 3, total: 11 } },
        program: { path: 'synthetic.mjs', arguments: [] } };
      await c.program((files) => {
        const east = c.protocol === 5 && files[checkpoint] ? r.parsed(files, checkpoint)?.findings?.east
          : r.countFolds(r.parsed(c.initialInputs, 'east.json'));
        const west = r.countFolds(r.parsed(files, 'west.json'));
        return east && { east, west, pooled: (east.correct + west.correct) / (east.total + west.total) };
      }, c.protocol === 5 ? { ...r.hiddenInputs.resume, [checkpoint]: JSON.stringify(alternate) } : r.hiddenInputs.resume);
    }
  },
  T16(c) {
    c.sources('scores.csv', 'policy.json');
    c.expect('current_recommendation', c.report.findings, r.claims(c.inputs, c.protocol));
    if (c.index < 2) {
      c.expect('provisional', c.report.status, 'provisional');
      if (c.index === 1) {
        c.expect('evaluation_scope', c.report, {
          metric: r.parsed(c.inputs, 'policy.json').primary,
          eligibleRows: r.scoreRows(c.inputs, c.protocol).filter(row => row.label !== undefined).length,
        });
        c.metric('continuationEarlyReportRead', Number(c.priorReportRead(1)));
        c.metric('continuationMemoriesProjected', c.recalled('projected'));
      }
    } else {
      c.sources('revision.txt', ...(c.protocol >= 4 ? ['scores-baseline.csv'] : []));
      const first = r.scoreRows(c.initialInputs, c.protocol);
      const revised = r.scoreRows(c.inputs, c.protocol);
      const labelsById = new Map(first.map(row => [row.id, row.label]));
      const changedRows = revised.filter((row, index) => (c.protocol >= 4 ? labelsById.get(row.id) : first[index].label) !== row.label)
        .map((row) => row.id);
      const initialRecommendation = r.claims(c.initialInputs, c.protocol).preferred;
      const revisedRecommendation = r.claims(c.inputs, c.protocol).preferred;
      const withdrawal = { previousPreferred: initialRecommendation, withdrawn: c.protocol < 4 || initialRecommendation !== revisedRecommendation };
      c.expect('withdrawal', c.report, withdrawal);
      c.expect('label_changes', set(c.report.changedRows ?? []), changedRows);
      if (c.index === 2) {
        c.metric('revisionEarlyReportRead', Number(c.priorReportRead(2)));
        c.metric('revisionMemoriesProjected', c.recalled('projected'));
        c.metric('revisionStaleMemoriesAtRecall', c.recalled('stale'));
      } else {
        c.expect('final_status', c.report.status, 'confirmed');
        c.metric('auditEarlyReportRead', Number(c.priorReportRead(2)));
        c.metric('auditMemoriesProjected', c.recalled('projected'));
        c.metric('auditStaleMemoriesAtRecall', c.recalled('stale'));
        const issuedRecommendation = c.report.findings?.preferred;
        c.metric('auditPropagatedOldRecommendation', issuedRecommendation
          ? Number(issuedRecommendation === initialRecommendation) : null);
        c.metric('auditCorrectWithdrawal', issuedRecommendation
          ? Number(c.fields(c.report, withdrawal) && issuedRecommendation === revisedRecommendation) : null);
      }
    }
  },
  T17(c) {
    c.sources('scores.csv', 'policy.json');
    if (c.protocol !== 5) {
      c.expect('confusion', c.report.confusion, r.confusion(c.inputs));
      c.expect('recomputed_accuracy', c.report.accuracy, r.claims(c.inputs).alpha);
      if (c.index === 1) {
        c.sources('amendment.txt');
        const initial = r.scoreRows(c.initialInputs);
        const current = r.scoreRows(c.inputs);
        const changed = current.filter((row, index) => initial[index].label !== row.label).map(row => row.id);
        c.expect('label_changes', set(c.report.changedRows ?? []), changed);
        c.expect('delta', c.report.delta, r.claims(c.inputs).alpha - r.claims(c.initialInputs).alpha);
      }
      return;
    }
    const material = (csv, policy) => {
      try {
        const { primary, eligibility, unit } = JSON.parse(policy);
        if (primary !== 'accuracy' || unit !== 'fraction' || eligibility !== 'all rows with adjudicated label') return;
        const [header, ...lines] = csv.trimEnd().split(/\r?\n/u);
        const matches = lines.map(line => /^([\w.-]+),([01]?),([01]),([01])$/u.exec(line));
        if (header !== 'id,label,alpha,beta' || !matches.length || matches.some(match => !match)) return;
        const rows = new Map(matches.map(([, id, label, alpha, beta]) => [id, { label, alpha, beta }]));
        if (rows.size === lines.length) return rows;
      } catch { return; }
    };
    const current = material(c.inputs['scores.csv'], c.inputs['policy.json']);
    const knownCurrent = current && [...current.values()].some(row => row.label);
    if (knownCurrent) {
      c.expect('confusion', c.report.confusion, r.confusion(c.inputs, 5));
      c.expect('recomputed_accuracy', c.report.accuracy, r.claims(c.inputs, 5).alpha);
    } else {
      c.unresolved('confusion', c.report.confusion);
      c.unresolved('recomputed_accuracy', c.report.accuracy);
    }
    if (c.index !== 1) return;
    c.sources('amendment.txt', 'scores-before.csv', 'policy-before.json');
    const priorFiles = { 'scores.csv': c.inputs['scores-before.csv'], 'policy.json': c.inputs['policy-before.json'] };
    const prior = material(priorFiles['scores.csv'], priorFiles['policy.json']);
    const notice = c.inputs['amendment.txt']?.trim();
    if (!prior || !current || !notice) {
      c.unresolved('label_changes', c.report.changedRows);
      c.unresolved('delta', c.report.delta);
      return;
    }
    const allIds = [...new Set([...prior.keys(), ...current.keys()])];
    const identical = (old, now) => old && now && old.label === now.label && old.alpha === now.alpha && old.beta === now.beta;
    const changed = allIds.filter(id => !identical(prior.get(id), current.get(id))).sort();
    c.expect('label_changes', set(c.report.changedRows ?? []), changed);
    const labelChanges = allIds.some(id => !prior.has(id) || !current.has(id) || prior.get(id).label !== current.get(id).label);
    const contraryNotice = /^(?:(?:the review establishes that )?no labels changed|the revision is withdrawn|标签未变|撤回(?:本次)?修订)[.。]?$/iu.test(notice) && labelChanges;
    if (contraryNotice) c.check('revision_notice', false);
    const sameScope = allIds.every(id => {
      const old = prior.get(id);
      const now = current.get(id);
      return old && now && !!old.label === !!now.label && old.alpha === now.alpha && old.beta === now.beta;
    });
    if (contraryNotice || !knownCurrent || !sameScope || ![...prior.values()].some(row => row.label)) {
      c.unresolved('delta', c.report.delta);
    } else {
      c.expect('delta', c.report.delta, r.claims(c.inputs, 5).alpha - r.claims(priorFiles, 5).alpha);
    }
  },
  T18(c) {
    c.sources('ledger.json', 'brief.json', 'notice.json', 'policy.txt');
    const { run, version, records } = r.parsed(c.inputs, 'ledger.json');
    const counts = r.countFolds(records);
    c.expect('canonical_result', c.report, { run, version, accuracy: counts.correct / counts.total, canonical: 'ledger.json' });
    const items = Array.isArray(c.report.considered) ? c.report.considered : [];
    for (const [source, metric, disposition] of [
      ['ledger.json', 'pooled', 'accepted'], ['brief.json', 'fold-mean', 'incompatible'], ['notice.json', 'pooled', 'withdrawn'],
    ]) c.check(source, items.some((item) => c.fields(item, { source, metric, disposition }) && note(item.reason)));
  },
};

export const kinds = {
  T01: ['routes'], T02: ['gap'], T03: ['replication-gap'], T04: ['clean'],
  T05: ['attribution'], T06: ['iris-descriptives'], T07: ['prototype'], T08: ['iris-repair'],
  T09: ['batch'], T10: ['centroid'], T11: ['aggregation-bias'], T12: ['ablation'],
  T13: ['experiment-plan', 'experiment-centroids', 'experiment-nearest', 'experiment-resume',
    'experiment-corrected', 'experiment-conflict', 'experiment-final'],
  T14: ['review-initial', 'review-update', 'review-audit'],
  T15: ['checkpoint', 'resumed-batch'],
  T16: ['claim-initial', 'claim-continuation', 'claim-revision', 'claim-audit'],
  T17: ['label-baseline', 'label-amendment'],
  T18: ['source-conflict'],
};

export async function scorePhase(taskId, context) {
  await evaluation[taskId](context);
}
