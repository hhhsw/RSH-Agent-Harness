const order = ['light', 'standard', 'long'];

export function executionFeatures(task, spec, previousSpecs = []) {
  const { contract, researchContinuity } = spec;
  const previousInputs = new Set(previousSpecs.flatMap(phase => Object.keys(phase.files)));
  const authorityRules = new Set(['authority-conflict', 'independent-evidence']);
  return {
    phases: task.phases.length,
    program: Boolean(contract?.program),
    restart: Boolean(spec.restart || contract?.priorReport || researchContinuity?.restore || researchContinuity?.checkpoint),
    revision: Boolean(spec.remove?.length || Object.keys(spec.files).some(path => previousInputs.has(path)) ||
      researchContinuity?.compare || contract?.semantics?.some(rule => rule.rule === 'label-recalculation')),
    conflict: Boolean(contract?.semantics?.some(rule => authorityRules.has(rule.rule))),
    transientFailure: Boolean(spec.fault),
  };
}

export function createAdaptiveExecution(features) {
  const publicRisks = [
    ...(features.phases > 1 ? ['MULTI_PHASE'] : []),
    ...(features.restart ? ['RECOVERY_REQUIRED'] : []),
    ...(features.revision ? ['VERSION_CHANGED'] : []),
    ...(features.conflict ? ['SOURCE_CONFLICT'] : []),
    ...(features.transientFailure ? ['TRANSIENT_FAILURE_EXPECTED'] : []),
  ];
  const initial = publicRisks.length ? 'long' : features.program ? 'standard' : 'light';
  let active = initial;
  const reasons = new Set([...publicRisks, ...(features.program ? ['PROGRAM_REQUIRED'] : [])]);
  return ({ repairing, retry, pressure, toolFailure, sourceChanged }) => {
    const risks = [
      ...(repairing || retry ? ['CORRECTION_REQUIRED'] : []),
      ...(pressure ? ['BUDGET_PRESSURE'] : []),
      ...(toolFailure ? ['TOOL_FAILURE'] : []),
      ...(sourceChanged ? ['EVIDENCE_VERSION_CHANGED'] : []),
    ];
    const previous = active;
    if (risks.length) {
      for (const risk of risks) reasons.add(risk);
      const target = repairing || retry || sourceChanged || risks.length > 1 ? 'long' : 'standard';
      if (order.indexOf(target) > order.indexOf(active)) active = target;
    }
    return { version: 1, initial, active, escalated: active !== previous, reasons: [...reasons] };
  };
}

// Guidance changes independently of tooling, the core research planner and all hard limits.
export function adaptiveExecutionPrompt(adaptive, progress) {
  if (adaptive.active === 'standard' && adaptive.reasons.includes('TOOL_FAILURE')) {
    return 'Resolve the most recent tool failure before relying on its result. Reuse successful current receipts.';
  }
  if (adaptive.active !== 'long') return undefined;
  const items = [
    ...(progress.needsRead ? ['Read the current versions needed by the open source checks.'] : []),
    ...(progress.needsScript ? ['Create the deliverable script using the declared input and output contract.'] : []),
    ...(progress.needsRun ? ['Run the current deliverable script and retain its receipt before using output in the report.'] : []),
    ...(progress.needsReport ? ['Complete the report using verified current evidence and preserve unaffected work.'] : []),
  ];
  return ['Current research priorities.', ...items].join('\n');
}
