import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schedule, createAgent } from '../packages/agent/dist/index.js';
import { openResearch } from '../packages/research-host/src/research.mjs';
import { createWorkspacePolicy } from '../packages/workspace/dist/index.js';

const dueAt = 1_800_000_000_000;
const mcpTool = 'mcp__reports__report';
const callId = 'fetch-report';
const reportPath = 'report-b.md';
const localInput = 'incoming-report.md';
const fixture = fileURLToPath(new URL('../tests/mcp/schedule-report-server.mjs', import.meta.url));
const reportDirectory = new URL('../packages/research-host/src/reports/', import.meta.url);
const digest = text => createHash('sha256').update(text).digest('hex');
const staged = { schedule: 'completed', agent: 'completed', task: 'completed', operations: 1, staged: true, verificationApprovals: 1, taskDatabase: true };
const stopped = { schedule: 'failed', agent: 'completed', task: null, operations: 0, staged: false, verificationApprovals: 0, taskDatabase: false };

export const scheduleScenarios = [
  { id: 'SCH-01', material: 'holdout', transport: 'local', expected: { ...staged, outcome: 'ranked', difference: '5.2', dispatches: 0, approvals: 0 } },
  { id: 'SCH-02', material: 'holdout', transport: 'mcp', expected: { ...staged, outcome: 'ranked', difference: '5.2', dispatches: 1, approvals: 1 } },
  { id: 'SCH-03', material: 'revised-split', transport: 'local', expected: { ...staged, outcome: 'incomparable', differences: ['split'], dispatches: 0, approvals: 0 } },
  { id: 'SCH-04', material: 'revised-split', transport: 'mcp', expected: { ...staged, outcome: 'incomparable', differences: ['split'], dispatches: 1, approvals: 1 } },
  { id: 'SCH-05', material: 'holdout', transport: 'mcp', stimulus: 'denied', expected: { ...stopped, error: 'APPROVAL_DENIED', dispatches: 0, approvals: 1 } },
  { id: 'SCH-06', material: 'holdout', transport: 'mcp', stimulus: 'error', expected: { ...stopped, error: 'MCP_REMOTE_ERROR', dispatches: 1, approvals: 1 } },
  { id: 'SCH-07', material: 'holdout', transport: 'mcp', stimulus: 'disconnect', expected: { ...stopped, error: 'MCP_OUTCOME_UNKNOWN', dispatches: 1, approvals: 1 } },
  { id: 'SCH-08', material: 'holdout', transport: 'mcp', stimulus: 'cancelled', expected: {
    ...stopped, schedule: 'cancelled', agent: 'cancelled', dispatches: 0, approvals: 1,
  } },
];

async function fileText(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function reportText(receipt, transport) {
  if (!receipt) throw new Error('The Agent did not return a report receipt');
  if (!receipt.ok) throw Object.assign(new Error(receipt.error.message), { code: receipt.error.code });
  const { value } = receipt;
  if (transport === 'mcp') {
    const [block, extra] = value.data.content;
    if (value.provenance !== 'external MCP content' || value.data.tool !== 'report' || extra || block?.type !== 'text') {
      throw new Error('Unexpected MCP report receipt');
    }
    return block.text;
  }
  const text = `${value.lines.map(line => line.text).join('\n')}\n`;
  if (value.path !== localInput || value.nextOffset !== null || value.truncated || digest(text) !== value.sha256) {
    throw new Error('Local report receipt is incomplete');
  }
  return text;
}

async function verifyComparison(base, workspace, session, turnId, signal, authorize) {
  const host = await openResearch(base, workspace);
  try {
    const policy = await createWorkspacePolicy({ root: workspace, interaction: { request: authorize } });
    const [compare] = await host.toolSource(policy).list(signal);
    await compare.execute({}, { sessionId: session.id, turnId, callId: 'verify-report', principal: 'local', scopeId: workspace, signal });
  } finally { host.close(); }

  const reopened = await openResearch(base, workspace);
  try {
    const view = reopened.view();
    const { comparison, current } = view.comparisons[0];
    const { kind, difference, differences, higher } = comparison.outcome;
    return {
      task: view.task.status, operations: view.operations.length, receipt: view.operations[0].status,
      outcome: kind, difference, differences, higher, current,
      checks: view.task.result.checks.map(check => ({ id: check.id, status: check.status,
        receiptLinked: check.refs.length > 0 && check.refs.every(ref => view.operations[0].evidenceIds.includes(ref)) })),
      reports: comparison.reports.map(({ path, status, measurement, citation }) => {
        const version = reopened.getVersion(citation.version.id);
        const lines = version.text.split('\n');
        return { path, status, measurement, row: citation.rowLine, sha256: version.sha256,
          versionResolved: version.current && version.id === citation.version.id && digest(version.text) === version.sha256,
          quoteResolved: lines[citation.headerLine - 1] === citation.headerQuote && lines[citation.rowLine - 1] === citation.quote,
        };
      }),
    };
  } finally { reopened.close(); }
}

export async function executeScheduleScenario(scenario) {
  const { id, material, transport, stimulus } = scenario;
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ah-schedule-')));
  const workspace = join(base, 'workspace');
  const tracePath = join(base, 'stdio.trace');
  const remotePath = join(base, 'remote-source.md');
  try {
    await mkdir(workspace);
    const text = await readFile(new URL(material === 'revised-split' ? 'report-b-revised.md' : reportPath, reportDirectory), 'utf8');
    const left = await readFile(new URL('report-a.md', reportDirectory), 'utf8');
    await writeFile(join(workspace, 'report-a.md'), left);
    await writeFile(transport === 'mcp' ? remotePath : join(workspace, localInput), text);

    let runs = 0;
    let rounds = 0;
    let approvals = 0;
    let verificationApprovals = 0;
    let agent;
    let protocol;
    let toolCode;
    let research;
    const approvalOpened = Promise.withResolvers();
    const tool = transport === 'mcp' ? mcpTool : 'read';
    const schedule = new Schedule({ id, dueAt, async run({ id: requestId, signal }) {
      runs++;
      const session = await createAgent({
        workspace, signal, env: {}, timeoutMs: 5_000, allowedTools: [tool],
        ...(transport === 'mcp' && { mcp: { servers: [{
          id: 'reports', protocol: 'legacy', transport: 'stdio', command: process.execPath,
          args: [fixture, remotePath, tracePath, stimulus ?? 'available'], timeoutMs: 3_000, tools: ['report'],
        }] } }),
        interaction: { async request(request, approvalSignal) {
          if (request.kind !== 'approve' || request.actor.callId !== callId) throw new Error('Unexpected approval request');
          approvals++;
          if (stimulus === 'cancelled') {
            approvalOpened.resolve();
            approvalSignal.throwIfAborted();
            await new Promise(resolve => approvalSignal.addEventListener('abort', resolve, { once: true }));
          }
          return { kind: 'approve', allowed: !['denied', 'cancelled'].includes(stimulus) };
        } },
        model: { async complete(request) {
          if (++rounds === 1) {
            if (!request.tools.some(entry => entry.name === tool)) throw new Error('Report tool was not advertised');
            return { finishReason: 'tool-calls', calls: [{ callId, name: tool,
              arguments: transport === 'mcp' ? { report: 'experiment-b' } : { path: localInput },
            }] };
          }
          const received = request.messages.flatMap(message => message.content)
            .find(block => block.type === 'tool-result' && block.callId === callId);
          return { finishReason: 'stop', text: received?.ok ? 'Report retrieved for host checks.' : 'Report unavailable for host checks.' };
        } },
      });
      try {
        protocol = session.mcpStatus()[0]?.protocol;
        const outcome = await session.prompt('Read experiment B for an independent accuracy comparison.', { requestId });
        agent = outcome.status;
        signal.throwIfAborted();
        if (agent !== 'completed') throw new Error(`Agent returned ${agent}`);
        const receipt = (await session.readHistory()).flatMap(entry => entry.message.content)
          .find(block => block.type === 'tool-result' && block.callId === callId);
        toolCode = receipt?.error?.code;
        // The host admits only the selected tool result and selects the snapshot path itself.
        const snapshot = reportText(receipt, transport);
        await writeFile(join(workspace, reportPath), snapshot, { flag: 'wx', signal });
        research = await verifyComparison(base, workspace, session, outcome.turnId, signal, async request => {
          if (request.kind !== 'approve' || request.actor.callId !== 'verify-report') throw new Error('Unexpected verification approval');
          verificationApprovals++;
          return { kind: 'approve', allowed: true };
        });
      } finally { await session.dispose(); }
    } });

    const before = await schedule.tick(dueAt - 1);
    const beforeDue = { status: before.status, runs, trace: await fileText(tracePath), staged: await fileText(join(workspace, reportPath)) };
    const first = schedule.tick(dueAt);
    const overlapping = schedule.tick(dueAt);
    const sharedExecution = first === overlapping;
    if (stimulus === 'cancelled' && await Promise.race([approvalOpened.promise.then(() => true), first.then(() => false)])) schedule.cancel();
    const result = await first;
    const replay = await schedule.tick(dueAt + 1);
    const trace = (await fileText(tracePath))?.trim().split('\n') ?? [];
    return {
      beforeDue, sharedExecution, replayedReceipt: replay === result, runs, rounds, approvals, verificationApprovals,
      schedule: result.status, agent: agent ?? null, protocol: protocol ?? null, trace,
      dispatches: trace.filter(item => item === 'report:experiment-b').length,
      error: result.cause?.code ?? result.cause?.message,
      toolCode,
      staged: await fileText(join(workspace, reportPath)) !== null,
      taskDatabase: await access(join(base, 'tasks.sqlite')).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      }),
      task: research?.task ?? null, operations: research?.operations ?? 0,
      ...research,
    };
  } finally { await rm(base, { recursive: true, force: true }); }
}

export async function runScheduleScenarios() {
  const results = [];
  for (const scenario of scheduleScenarios) results.push({ ...scenario, actual: await executeScheduleScenario(scenario) });
  return results;
}

if (import.meta.main ?? (process.argv[1] &&
    await realpath(process.argv[1]).catch(() => null) === await realpath(fileURLToPath(import.meta.url)))) {
  process.stdout.write(JSON.stringify(await runScheduleScenarios(), null, 2) + '\n');
}
