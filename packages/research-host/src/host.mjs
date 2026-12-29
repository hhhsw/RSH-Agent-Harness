import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent } from '@ah/agent';
import { compareTool, demoModel, loadSkill, memoryTool, prompts, researchSkill, rolePrompt } from './demo-model.mjs';
import { researchModels } from './model.mjs';
import { openResearch, researchSourceId, safeReceipt } from './research.mjs';
import {
  ResearchHostError, checkStatePaths, holdDataLease, loadReport, openCatalog, prepareDirectories, reports,
  revisedReport, saveReport, seedReports, uuidPattern,
} from './storage.mjs';

export { ResearchHostError, digestPattern, readReportFile } from './storage.mjs';

const commands = Object.freeze({
  compare: { tools: [loadSkill, compareTool] },
  retain: { tools: [memoryTool], purpose: 'retain' },
  retrieve: { tools: [] },
  recheck: { tools: [loadSkill, compareTool] },
  correct: { tools: [memoryTool], purpose: 'correct' },
});
export const researchCommands = Object.freeze(Object.keys(commands));

// 对外轨迹只记录显式挑选的事件字段，供状态和命令验收复用。
function publicEvent(event) {
  const { streamId, seq, timestamp, type, turnId, callId } = event;
  const detail = event.payload;
  let payload;
  switch (type) {
    case 'turn_start': payload = {}; break;
    case 'turn_end': payload = { status: detail.outcome.status }; break;
    case 'tool_start':
    case 'tool_end': payload = { name: detail.name, ok: detail.ok, code: detail.code }; break;
    case 'interaction_requested': payload = { id: detail.id, kind: detail.kind }; break;
    case 'interaction_resolved': payload = { id: detail.id, outcome: detail.outcome }; break;
    case 'memory_extraction': payload = {
      id: detail.id, purpose: detail.purpose, scope: detail.scope, status: detail.status,
      received: detail.received, receipts: detail.receipts?.map(safeReceipt),
    }; break;
    case 'memory_projection': payload = {
      round: detail.round, attempt: detail.attempt, availableChars: detail.availableChars,
      selected: detail.selected, omitted: detail.omitted, degraded: detail.degraded,
    }; break;
    case 'skill_loaded': payload = { id: detail.id, version: detail.version }; break;
    case 'memory_retention': payload = { sourceIds: detail.sourceIds }; break;
    default: return;
  }
  return { streamId, seq, timestamp, type, turnId, callId, payload };
}

function publicHistory(nodes) {
  return nodes.flatMap(({ nodeId, message, createdAt }) => {
    if (message.role !== 'user' && message.role !== 'assistant') return [];
    const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    return text.trim() ? [{ id: nodeId, role: message.role, text: text.slice(0, 16_000), at: createdAt }] : [];
  }).slice(-100);
}

function reportById(id) {
  const report = reports.find(report => report.id === id);
  if (!report) throw new ResearchHostError('REPORT_NOT_FOUND', '只可选择报告 a 或 b。');
  return report;
}

// 回合结束只是验收前提。分别用当前比较结果、已提交记忆回执或实际投影判断命令结果。
function commandStatus(command, turn, events, snapshot) {
  if (turn.status === 'cancelled') return 'cancelled';
  if (events.some(event => event.type === 'interaction_resolved' && event.payload.outcome === 'denied' ||
                         event.type === 'tool_end' && event.payload.code === 'APPROVAL_DENIED')) return 'denied';
  if (turn.status !== 'completed' || snapshot.research.degraded) return 'incomplete';
  if (command === 'retrieve') {
    const projection = snapshot.memory.projection;
    return projection && !projection.degraded.length && !snapshot.memory.degraded?.length ? 'completed' : 'incomplete';
  }
  if (commands[command].purpose) {
    return events.some(event => event.type === 'memory_extraction' && event.payload.status === 'completed' &&
      event.payload.receipts?.some(receipt => receipt.decision === 'committed')) ? 'completed' : 'incomplete';
  }
  const compared = events.some(event => event.type === 'tool_end' && event.payload.name === compareTool && event.payload.ok);
  return compared && snapshot.research.task?.status === 'completed' && snapshot.research.comparisons[0]?.current
    ? 'completed' : 'incomplete';
}

/** 管理一个本地案例。每个回合使用独立的工具白名单和审批回调。 */
export async function openResearchHost({ dataDirectory, mode = 'demo', env = process.env } = {}) {
  const models = researchModels(mode, env);
  const { base, workspace } = await prepareDirectories(dataDirectory);
  await checkStatePaths(base, ['host-lease.sqlite']);
  const lease = holdDataLease(base);
  let catalog;
  let research;
  const shutdown = new AbortController();
  let active;
  let closed;

  function release() {
    try { research?.close(); }
    finally {
      try { catalog?.close(); } finally { lease.close(); }
    }
  }

  try {
    await checkStatePaths(base, ['host.sqlite', 'tasks.sqlite', 'evidence.sqlite']);
    catalog = openCatalog(base);
    if (!catalog.initialized()) {
      await seedReports(workspace);
      catalog.recordInitialized();
    }
    research = await openResearch(base, workspace);
  } catch (error) {
    release();
    throw error;
  }

  // 在持有目录租约时，进程内也只允许一个案例操作。关闭信号会传给当前操作。
  function operate(action, signal = shutdown.signal) {
    if (closed) throw new ResearchHostError('HOST_CLOSED', '本地科研宿主已关闭。');
    if (active) throw new ResearchHostError('HOST_BUSY', '请等待当前操作结束。');
    const stopped = AbortSignal.any([signal, shutdown.signal]);
    stopped.throwIfAborted();
    active = Promise.resolve().then(() => action(stopped)).finally(() => { active = undefined; });
    return active;
  }

  function selectSession(id) {
    if (id === undefined) return catalog.latest();
    const meta = typeof id === 'string' && uuidPattern.test(id) && catalog.get(id);
    if (!meta) throw new ResearchHostError('SESSION_NOT_FOUND', '找不到该会话。');
    return meta;
  }

  function openAgent(meta, { resumeOnly, command, approve, signal }) {
    const spec = commands[command];
    return createAgent({
      workspace,
      sessionId: meta.id,
      storage: 'local',
      storageDirectory: join(base, 'sdk'),
      resumeOnly,
      signal,
      timeoutMs: 60_000,
      rolePrompt,
      allowedTools: spec?.tools ?? [],
      ...(spec?.tools.includes(compareTool) && {
        skillRoots: [{ id: 'rsh', path: fileURLToPath(new URL('../../../skills/', import.meta.url)), trusted: true }],
        skillSelection: [researchSkill],
        toolSources: policy => [research.toolSource(policy)],
        settledToolSources: [researchSourceId],
      }),
      model: command ? models.main : demoModel,
      streaming: false,
      env: {},
      interaction: { async request(input, approvalSignal) {
        approvalSignal.throwIfAborted();
        const allowed = input.kind === 'approve' && input.actor?.sessionId === meta.id &&
          await approve?.(input, approvalSignal) === true;
        return { kind: 'approve', allowed };
      } },
      systemB: {
        directory: research.memoryDirectory,
        scopes: research.scopes,
        extractionModel: models.extraction,
        authorizeExtraction: (proposal, signal) => proposal.purpose === spec?.purpose
          ? research.authorizeExtraction(proposal, signal) : undefined,
        async beforeProjection(_origin, signal) { await research.refresh(signal); },
      },
    });
  }

  async function snapshot(meta, signal) {
    let degraded = false;
    try { await research.refresh(signal); } catch { signal.throwIfAborted(); degraded = true; }
    const events = meta ? catalog.events(meta.id) : [];
    return {
      session: meta,
      lastTurn: events.findLast(event => event.type === 'turn_end')?.payload,
      research: { ...research.view(), degraded },
      memory: research.memoryView(events.findLast(event => event.type === 'memory_projection')),
    };
  }

  return {
    sessions: () => operate(() => ({ sessions: catalog.list() })),
    status: (sessionId) => operate(signal => snapshot(selectSession(sessionId), signal)),
    trace: (sessionId) => operate(async signal => {
      const session = selectSession(sessionId);
      if (!session) throw new ResearchHostError('SESSION_NOT_FOUND', '当前案例没有会话。');
      const agent = await openAgent(session, { resumeOnly: true, signal });
      try {
        const { branchId, cursor } = agent.getSnapshot();
        return { session, branchId, cursor, messages: publicHistory(await agent.readHistory()), events: catalog.events(session.id) };
      } finally { await agent.dispose(); }
    }),
    run(command, { sessionId, approve, signal } = {}) {
      if (!Object.hasOwn(commands, command)) throw new ResearchHostError('INVALID_COMMAND', '未知科研命令。');
      return operate(async stopped => {
        const saved = sessionId === undefined ? undefined : selectSession(sessionId);
        const meta = saved ?? { id: randomUUID(), createdAt: new Date().toISOString() };
        const agent = await openAgent(meta, { resumeOnly: Boolean(saved), command, approve, signal: stopped });
        try {
          if (!saved) catalog.insert(meta);
          let persistenceError;
          const frames = [];
          agent.subscribe(event => {
            const frame = publicEvent(event);
            if (!frame) return;
            frames.push(frame);
            try { catalog.push(meta.id, frame); } catch (error) { persistenceError ??= error; }
          });
          const turn = await agent.prompt(prompts[command]);
          if (persistenceError) throw persistenceError;
          // 取消回合也要读取最终落盘状态，因此用独立信号读取这次快照。
          const observed = await snapshot(meta, turn.status === 'cancelled' ? new AbortController().signal : stopped);
          const events = frames.filter(event => event.turnId === turn.turnId);
          return {
            command, mode, ...observed, status: commandStatus(command, turn, events, observed),
            turn: { id: turn.turnId, status: turn.status, text: turn.output?.text?.slice(0, 16_000) },
            events,
          };
        } finally { await agent.dispose(); }
      }, signal);
    },
    readReport: id => operate(() => loadReport(workspace, reportById(id))),
    replaceReport: (id, { text, sha256, demoRevision = false }) => operate(async signal => {
      const report = reportById(id);
      if (demoRevision && id !== 'b') throw new ResearchHostError('INVALID_REPORT', '示例修订仅适用于报告 b。');
      const expected = sha256 === undefined ? (await loadReport(workspace, report)).sha256 : sha256;
      const saved = await saveReport(workspace, report, demoRevision ? await revisedReport() : text, expected);
      // 替换已经提交。刷新中断时在回执中标记待同步，保留已保存的版本。
      try { await research.refresh(signal); } catch { return { ...saved, evidenceRefresh: 'pending' }; }
      return { ...saved, evidenceRefresh: 'completed' };
    }),
    version: id => operate(() => {
      const version = typeof id === 'string' && uuidPattern.test(id) && research.getVersion(id);
      if (!version) throw new ResearchHostError('VERSION_NOT_FOUND', '找不到该报告版本。');
      return version;
    }),
    close() {
      if (!closed) {
        shutdown.abort();
        closed = Promise.resolve(active).catch(() => undefined).then(release);
      }
      return closed;
    },
  };
}
