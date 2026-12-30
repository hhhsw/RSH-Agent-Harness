import type { ResearchAcceptance, ResearchFileSnapshot, ResearchTaskContract, ResearchTaskReceipt } from './research-contract-types';

export function researchTaskProgress(contract: ResearchTaskContract, acceptance: ResearchAcceptance,
  files: readonly ResearchFileSnapshot[], receipts: readonly ResearchTaskReceipt[]) {
  const phaseReceipts = receipts.filter(receipt => receipt.phaseId === acceptance.phaseId);
  const currentReceipt = (file: ResearchFileSnapshot, operation: 'read' | 'write') => phaseReceipts.some(receipt =>
    receipt.operation === operation && receipt.file.path === file.path && receipt.file.sha256 === file.sha256 &&
    receipt.file.revision === file.revision);
  const needsRead = acceptance.issues.some(issue => issue.stage === 'sources' &&
    (issue.message.startsWith('read the current version') || issue.diagnostic?.code === 'PRIOR_REPORT_REQUIRED') &&
    issue.diagnostic?.disposition !== 'blocked');
  const runIssues = new Set(['INVALID_ARGUMENTS', 'INVALID_SCRIPT', 'RUN_REQUIRED', 'STALE_RUN', 'STDOUT_JSON', 'STDOUT_FIELD']);
  const needsRun = !!contract.program && (!acceptance.execution || !!acceptance.rerun || acceptance.issues.some(issue =>
    issue.stage === 'execution' && (runIssues.has(issue.diagnostic?.code ?? '') || issue.diagnostic?.code === 'EXTRA_FIELD')));
  const hasScript = files.some(file => !file.input && /\.(?:[cm]?js)$/u.test(file.path) &&
    (!contract.program?.freshScript || currentReceipt(file, 'write')));
  const needsScript = needsRun && !hasScript;
  const needsReport = !acceptance.artifact || acceptance.issues.some(issue =>
    issue.stage === 'report' || issue.stage === 'sources' && !issue.message.startsWith('read the current version') ||
    issue.stage === 'execution' && !needsRun);
  const completed = [
    ...files.filter(file => (contract.requiredSources.includes(file.path) ||
      acceptance.sources.some(source => source.file.path === file.path)) && currentReceipt(file, 'read'))
      .map(({ path, sha256, revision }) => ({ operation: 'read', file: { path, sha256, revision } })),
    ...(acceptance.execution ? [{ operation: 'run', file: acceptance.execution.file,
      stdoutSha256: acceptance.execution.stdoutSha256 }] : []),
    ...(acceptance.artifact ? [{ operation: 'write', file: acceptance.artifact.file }] : []),
  ];
  return {
    contractId: contract.id, goal: contract.goal, required: contract.program ? ['sources', 'script', 'execution', 'report'] : ['sources', 'report'],
    completed, open: acceptance.issues, needsRead, needsRun, needsScript, needsReport,
    ready: !acceptance.issues.length,
  };
}

export type ResearchTaskProgress = ReturnType<typeof researchTaskProgress>;

export interface ResearchExecutionBudget {
  readonly requests: number;
  readonly input: number;
  readonly output: number;
  readonly timeMs: number;
  readonly tools: number;
  readonly spend: number;
  readonly inputPerRequest: number;
  readonly contextWindow: number;
  readonly maxOutput: number;
  readonly inputRate: number;
  readonly outputRate: number;
}

export type ResearchExecutionStage = 'execution' | 'warning' | 'delivery' | 'acceptance' | 'final';

export const researchExecutionPolicyVersion = 2;

interface ResearchDeliveryRepair {
  readonly kind: 'program' | 'report';
  readonly orderedToolBatches: boolean;
  readonly inputGrowth?: number;
}

export function planResearchExecution(progress: ResearchTaskProgress, budget: ResearchExecutionBudget,
  availableTools: readonly string[], repairing = false, repair?: ResearchDeliveryRepair) {
  const fixingProgram = repair?.kind === 'program';
  if (fixingProgram) progress = { ...progress, needsScript: true, needsRun: true, needsReport: true };
  const finalOutput = Math.min(512, budget.maxOutput);
  // Reads can share a round. A script must run before its results can be included in the report.
  const workRequests = Number(progress.needsRead) + Number(progress.needsScript) + Number(progress.needsRun) +
    Number(progress.needsReport) - Number(fixingProgram && repair.orderedToolBatches);
  const deliveryOutput = Math.min(budget.maxOutput, progress.needsScript || progress.needsReport ? 4096 : 768);
  const requests = workRequests + 1;
  const output = workRequests * deliveryOutput + finalOutput;
  const input = requests * budget.inputPerRequest + (repair?.inputGrowth ?? 0);
  const timeMs = requests * 1_000;
  const spend = (repair ? requests * budget.contextWindow : input) * budget.inputRate + output * budget.outputRate;
  const repairTools = (fixingProgram ? 3 : 1) + Number(progress.needsRead);
  const reserve = { requests, output, input, timeMs, spend, ...(repair && { tools: repairTools }) };
  const exploration = {
    requests: budget.requests - requests,
    input: budget.input - input - Math.ceil(budget.inputPerRequest / 4),
    output: budget.output - output,
    timeMs: budget.timeMs - timeMs,
    spend: budget.spend - spend,
  };
  const selected = (names: readonly string[]) => availableTools.filter(name => names.includes(name));
  const nearLimit = exploration.requests <= 1 || exploration.input < budget.inputPerRequest ||
    exploration.output < budget.maxOutput || exploration.timeMs < 10_000 ||
    exploration.spend < budget.inputPerRequest * budget.inputRate + budget.maxOutput * budget.outputRate ||
    budget.inputPerRequest * 2 > budget.contextWindow;
  const hasCurrentRun = progress.completed.some(item => item.operation === 'run');
  const startingDelivery = !progress.needsRead && (hasCurrentRun && progress.needsReport ||
    nearLimit && (progress.needsReport || progress.needsRun && !progress.needsScript));
  let stage: ResearchExecutionStage = 'execution';
  if (progress.ready) stage = 'final';
  else if (repairing || progress.completed.some(item => item.operation === 'write') && !progress.needsRun) stage = 'acceptance';
  else if (startingDelivery) stage = 'delivery';
  else if (nearLimit) stage = 'warning';
  const needed = [
    ...(progress.needsRead || progress.needsScript || progress.needsRun ? ['read_file'] : []),
    ...(progress.needsScript || progress.needsReport || progress.needsRun ? ['write_file'] : []),
    ...(progress.needsRun ? ['run_js'] : []),
  ];
  // Leave room for an independent check even when a current run exists.
  const canVerify = repair?.kind !== 'report' && (stage === 'acceptance' || stage === 'delivery') && progress.needsReport &&
    exploration.requests >= 1 && exploration.input >= 0 && exploration.output >= 0 &&
    exploration.timeMs >= 5_000 && exploration.spend >= 0 && budget.tools > 1;
  const verificationTools = hasCurrentRun ? ['list_files', 'read_file', 'run_js'] : ['read_file', 'run_js'];
  const tools = stage === 'final' ? [] : stage === 'execution' ? [...availableTools] :
    selected(canVerify ? [...needed, ...verificationTools] : needed);
  const blocked = progress.ready ? undefined : budget.requests < (repair ? requests : 2) ? 'DELIVERY_REQUEST_LIMIT' :
    budget.tools < (repair ? repairTools : 1) || !tools.length || progress.needsReport && !availableTools.includes('write_file') ||
    progress.needsRead && !availableTools.includes('read_file') || progress.needsRun && !availableTools.includes('run_js') ||
    progress.needsScript && !availableTools.includes('write_file') ? 'DELIVERY_TOOL_LIMIT' :
    budget.timeMs < (repair ? timeMs : 2_000) ? 'DELIVERY_TIME_LIMIT' :
    budget.output < (repair ? output : finalOutput + 1) ? 'DELIVERY_OUTPUT_LIMIT' :
    repair && budget.input < input ? 'DELIVERY_INPUT_LIMIT' :
    repair && budget.spend < spend ? 'SPEND_LIMIT' :
    budget.input < budget.inputPerRequest && budget.input <= 256 ? 'DELIVERY_INPUT_LIMIT' : undefined;
  return { stage, tools, reserve, exploration, blocked, finalOutput,
    maxOutput: Math.min(budget.output - (stage === 'final' ? 0 : finalOutput),
      stage === 'warning' && !progress.needsScript && !progress.needsReport ? deliveryOutput : budget.maxOutput) };
}
