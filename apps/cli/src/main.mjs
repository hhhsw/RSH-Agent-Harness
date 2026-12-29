import { parseArgs } from 'node:util';
import { digestPattern, openResearchHost, readReportFile, ResearchHostError, researchCommands } from '@ah/research-host';

const usage = `用法：pnpm rsh <命令> --data-dir DIR [--json]

  compare | recheck         比较两份报告，记录引用和检查
  retain | correct          从当前已核对结论提取或修正项目记忆
  retrieve                  查看新一轮实际投影的项目记忆
  status | trace | sessions 查看检查、记忆、会话轨迹或会话列表
  report a|b                读取当前材料和版本摘要
  replace a|b --from FILE   导入 UTF-8 Markdown
  replace b --demo-revision 导入示例修订
  version ID                读取引用的历史版本

  --approve                仅授权本次比较或提取，省略即拒绝
  --session ID             继续指定会话，科研命令默认新建会话
                           status 和 trace 默认查看最新创建的会话
  --expect SHA256          替换前校验当前摘要，缺失报告用 missing
  --model                  显式启用 AH_LLM_* 配置的模型
  --json                   输出完整 JSON（pnpm --silent rsh 避免命令标题）

退出码：0 完成，1 宿主错误，2 参数错误，3 拒绝，4 未达到验收条件。`;

class UsageError extends Error {}

const reportCommands = new Set(['report', 'replace']);
const sessionCommands = new Set(['status', 'trace', ...researchCommands]);
const approvalCommands = new Set(['compare', 'recheck', 'retain', 'correct']);

function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        'data-dir': { type: 'string' }, session: { type: 'string' }, from: { type: 'string' },
        expect: { type: 'string' }, approve: { type: 'boolean' }, model: { type: 'boolean' },
        'demo-revision': { type: 'boolean' }, json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch { throw new UsageError('参数无效。请运行 --help。'); }
  const { values, positionals } = parsed;
  if (values.help || !argv.length) return {};
  const [command, operand] = positionals;
  const turnCommand = researchCommands.includes(command);
  const reportCommand = reportCommands.has(command);
  if (!sessionCommands.has(command) && !reportCommand && command !== 'sessions' && command !== 'version') {
    throw new UsageError('未知命令。请运行 --help。');
  }
  const needsOperand = reportCommand || command === 'version';
  if (positionals.length !== (needsOperand ? 2 : 1) || reportCommand && operand !== 'a' && operand !== 'b') {
    throw new UsageError('命令参数无效。请运行 --help。');
  }
  if (!values['data-dir']?.trim()) throw new UsageError('请用 --data-dir DIR 指定本地数据目录。');
  if (values.session !== undefined && (!values.session.trim() || !sessionCommands.has(command)) ||
      values.approve && !approvalCommands.has(command) || values.model && !turnCommand) {
    throw new UsageError('该命令不支持这些选项。请运行 --help。');
  }
  if (command === 'replace') {
    if (Boolean(values.from?.trim()) === Boolean(values['demo-revision']) || values['demo-revision'] && operand !== 'b') {
      throw new UsageError('请选择 --from FILE，或为报告 b 使用 --demo-revision。');
    }
  } else if (values.from !== undefined || values['demo-revision'] || values.expect !== undefined) {
    throw new UsageError('导入和摘要选项仅适用于 replace。');
  }
  if (values.expect !== undefined && values.expect !== 'missing' && !digestPattern.test(values.expect)) {
    throw new UsageError('--expect 须为 64 位小写十六进制摘要或 missing。');
  }
  return { command, operand, turnCommand, values };
}

async function execute(host, { command, operand, turnCommand, values }, signal) {
  if (turnCommand) {
    // 一次命令行显式批准最多放行一次交互请求，后续请求仍拒绝。
    let permitted = false;
    return host.run(command, {
      sessionId: values.session,
      signal,
      approve(input) {
        const allowed = values.approve === true && !permitted;
        permitted ||= allowed;
        process.stderr.write(terminalText(`${allowed ? '批准' : '拒绝'} · ${input.summary}\n`));
        return allowed;
      },
    });
  }
  if (command === 'replace') {
    const { text } = values.from ? await readReportFile(values.from) : {};
    return host.replaceReport(operand, { text, sha256: values.expect === 'missing' ? null : values.expect, demoRevision: values['demo-revision'] });
  }
  if (command === 'report') return host.readReport(operand);
  if (command === 'version') return host.version(operand);
  return host[command](values.session);
}

function evidenceLines(result) {
  const { task, comparisons } = result.research;
  const lines = [`科研任务 · ${task?.status ?? '未开始'}`];
  if (result.research.degraded) lines.push('证据刷新失败');
  for (const check of task?.result?.checks ?? []) lines.push(`  ${check.id} · ${check.status} · ${check.observation}`);
  const latest = comparisons[0];
  for (const report of latest?.comparison.reports ?? []) {
    if (report.status === 'verified') {
      lines.push(`  ${report.path}:${report.citation.rowLine} · ${report.measurement.value} ${report.measurement.unit} · ${latest.current ? '当前' : '待重核'} · ${report.citation.version.id}`);
    } else lines.push(`  ${report.path} · ${report.issue}`);
  }
  return lines;
}

function format(command, value) {
  if (command === 'sessions') return value.sessions.map(session => `${session.id}  ${session.createdAt}`).join('\n') || '暂无会话';
  if (command === 'trace') {
    return [`会话 · ${value.session.id}`, ...value.events.map(event => {
      const { name, status, outcome, code, selected, purpose, receipts } = event.payload;
      return [`  ${event.streamId.slice(0, 8)}/${event.seq}`, event.type, name, purpose, status, outcome, code,
        selected?.join(', '), receipts?.map(receipt => receipt.decision).join(', ')].filter(Boolean).join(' · ');
    })].join('\n');
  }
  if (command === 'replace') return `已替换 ${value.path} · ${value.sha256}\n证据刷新 · ${value.evidenceRefresh}`;
  if (command === 'report' || command === 'version') return `${value.path} · ${value.sha256 ?? '缺失'}\n\n${value.text}`.trimEnd();
  const lines = [];
  if (value.session) lines.push(`会话 · ${value.session.id}`);
  if (value.status) lines.push(`命令结果 · ${value.status}`);
  if (value.turn?.text) lines.push(value.turn.text);
  if (command === 'compare' || command === 'recheck' || command === 'status') lines.push(...evidenceLines(value));
  if (command === 'retrieve' || command === 'status') {
    const memories = command === 'retrieve' ? value.memory.projection?.entries ?? [] : value.memory.entries;
    lines.push(memories.length ? '项目记忆' : '暂无适用的项目记忆');
    for (const entry of memories) lines.push(`  ${entry.state} · ${entry.verification} · ${entry.text}`);
  }
  if (command === 'retain' || command === 'correct' || command === 'status') {
    const receipts = command === 'status' ? value.memory.receipts.slice(-3) : value.events.flatMap(event => event.payload.receipts ?? []);
    for (const receipt of receipts) lines.push(`  记忆回执 · ${receipt.decision} · ${receipt.reason ?? receipt.operation}`);
  }
  return lines.join('\n');
}

function terminalText(text) {
  // 报告和模型原文可能含有终端控制序列，展示时将其转为可读的转义文本。
  return text.replace(/\p{Cc}/gu, char =>
    char === '\n' || char === '\t' ? char : '\\x' + char.codePointAt(0).toString(16).padStart(2, '0'));
}

async function main() {
  let host;
  const controller = new AbortController();
  let interrupted;
  function interrupt(code) {
    interrupted ??= code;
    controller.abort();
  }
  const sigint = () => interrupt(130);
  const sigterm = () => interrupt(143);
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  try {
    const invocation = parse(process.argv.slice(2));
    if (!invocation.command) { console.log(usage); return; }
    const { command, values } = invocation;
    host = await openResearchHost({ dataDirectory: values['data-dir'], mode: values.model ? 'model' : 'demo' });
    const result = await execute(host, invocation, controller.signal);
    console.log(values.json ? JSON.stringify(result, null, 2) : terminalText(format(command, result)));
    process.exitCode = result.status === 'denied' ? 3
      : result.status === 'incomplete' || result.status === 'cancelled' || result.evidenceRefresh === 'pending' ? 4 : 0;
  } catch (error) {
    const message = error instanceof UsageError || error instanceof ResearchHostError ? error.message
      : error?.code === 'ENOENT' ? '找不到指定的本地文件。' : '本地科研宿主遇到错误。';
    console.error(terminalText(message));
    process.exitCode = error instanceof UsageError ? 2 : 1;
  } finally {
    // 中断信号先撤销当前命令，退出前等待宿主关闭以释放案例目录租约。
    try { await host?.close(); }
    finally {
      process.off('SIGINT', sigint);
      process.off('SIGTERM', sigterm);
      if (interrupted) process.exitCode = interrupted;
    }
  }
}

await main();
