const budgetError = /^(?:DELIVERY_\w+|FINALIZATION_LIMIT|REQUEST_LIMIT|INPUT_LIMIT(?:_EXCEEDED)?|OUTPUT_LIMIT|PHASE_TIME_LIMIT|CONTEXT_WINDOW_LIMIT|SPEND_LIMIT|TOOL_LIMIT|ROUND_LIMIT|REVIEW_LIMIT)$/u;
const invalidTools = new Set(['PROTOCOL', 'INVALID_TOOL_CALLS', 'DUPLICATE_CALL_ID', 'TOOL_NOT_ALLOWED']);

function modelReason({ normal, status, finish, error, candidateAvailable, answer }) {
  if (normal) return 'completed';
  if (finish === 'length' || status === 'truncated' || error === 'TRUNCATED_OUTPUT') return 'truncated';
  if (budgetError.test(error ?? '') || status === 'max-rounds') return 'budget-exhausted';
  if (finish === 'stop' && (candidateAvailable === false ||
      candidateAvailable === undefined && status === 'protocol-error' && !answer.trim() && error === 'protocol-error')) return 'empty';
  if (invalidTools.has(error) || finish === 'tool_calls' || finish === 'tool-calls') return 'tool-protocol';
  return 'failed';
}

export function terminalDelivery({ contract, acceptance, recovery = false, ...terminal }) {
  const execution = acceptance?.execution;
  const coreStatus = !contract.program ? 'not-required' : !execution ? 'missing' :
    execution.verifiedFindings === true || execution.verifiedFindings === undefined &&
      acceptance.issues.length === 0 ? 'verified' : 'unverified';
  const artifact = acceptance?.artifact;
  const accepted = Boolean(artifact && acceptance.issues.length === 0);
  const reason = modelReason(terminal);
  const sources = acceptance?.sources ?? [];
  let recovered = { status: recovery ? 'unavailable' : 'disabled' };
  if (recovery && reason === 'completed') recovered = { status: 'not-needed' };
  else if (recovery && accepted && sources.length) {
    const labels = sources.map(({ file }) => file.path + ' (SHA-256 ' + file.sha256 + ')');
    recovered = {
      status: 'generated',
      summary: 'The model final answer was unavailable (' + reason + '). The current artifact ' + artifact.file.path +
        ' passed the public checks. Verified sources: ' + labels.join(', ') + '.',
      artifact,
      sources,
    };
  }
  return {
    core: { status: coreStatus },
    artifact: { status: accepted ? 'accepted' : artifact ? 'unaccepted' : 'missing' },
    model: { reason, status: terminal.status, finish: terminal.finish ?? null, error: terminal.error ?? null },
    recovery: recovered,
  };
}
