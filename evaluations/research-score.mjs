import { isDeepStrictEqual as equal } from 'node:util';
import { checkIds, digest, skillId, toolName } from './research-fixtures.mjs';

const stripClaim = ({ claimId: _claimId, ...outcome }) => outcome;
const comparisons = state => state?.receipts?.flatMap(receipt => receipt.value?.comparison ?? []) ?? [];
const expectedRelation = (state, claimId, expectedCitations) => {
  const claim = state.claims.find(item => item.id === claimId);
  return claim?.status === 'supported' && claim.links.length === expectedCitations.length &&
    expectedCitations.every(citation => claim.links.some(link => link.relation === 'supports' && equal(link.citation, citation) &&
      state.versions.some(version => version.id === link.citation.version.id && version.current)));
};

function checkEvidence(step, actual) {
  const { expected } = step;
  const { state } = actual;
  if (expected.error) return state?.task === null && equal(state.receipts, []) &&
    equal(state.claims, []) && equal(state.versions, []);
  const receipt = state?.receipts?.at(-1);
  const comparison = receipt?.value?.comparison;
  if (!comparison || !state.task || !equal(state.task.requirements?.parameters, step.args) ||
      !equal(state.task.requirements?.checks?.map(check => [check.id, check.required]), checkIds.map(id => [id, true])) ||
      !equal(receipt.value.taskVersion, state.task.requirements.version)) return false;
  const taskChecks = state.task.checks;
  if (!equal(taskChecks.map(check => check.id), checkIds) ||
      !equal(taskChecks.map(check => check.status), expected.checks) ||
      !equal(comparison.checks.map(check => check.id), checkIds) ||
      !equal(comparison.checks.map(check => check.status), expected.checks) ||
      !equal(comparison.checks.map(check => check.refs.filter(ref => receipt.evidenceIds.includes(ref))), taskChecks.map(check => check.refs))) return false;
  const expectedComparisonStatus = expected.status === 'completed' ? 'complete' : expected.status;
  if (comparison.status !== expectedComparisonStatus || comparison.metric !== step.args.metric.trim().toLowerCase() ||
      !equal(stripClaim(comparison.outcome), expected.outcome) || comparison.reports.length !== 2 ||
      receipt.status !== 'committed') return false;
  const expectedReportClaims = [];
  for (const [index, report] of expected.evidence.entries()) {
    const observed = comparison.reports[index];
    const version = state.versions.find(version => version.path === report.path);
    const check = taskChecks[index];
    if (observed?.path !== report.path || !version || !version.current ||
        version.sha256 !== report.sha256 || version.issue !== report.sourceIssue) return false;
    if (report.issue) {
      if (observed.status !== 'unavailable' || observed.issue !== report.issue || check.refs.length) return false;
      continue;
    }
    const { citation, measurement, claimId } = observed;
    const supplied = step.input.reports[index];
    if (observed.status !== 'verified' || !citation || !measurement ||
        citation.version.id !== version.id || !equal(citation.version, version) ||
        citation.headerLine !== report.headerLine || citation.headerQuote !== report.headerQuote ||
        citation.rowLine !== report.rowLine || citation.quote !== report.quote || citation.tableHeading !== report.tableHeading ||
        !equal(measurement, { metric: supplied.Metric, value: supplied.Value, unit: supplied.Unit, dataset: supplied.Dataset,
          datasetVersion: supplied['Dataset Version'], split: supplied.Split, setting: supplied.Setting }) ||
        !equal(check.refs, [claimId]) || !equal(comparison.checks[index].refs, [claimId, citation.id]) ||
        !expectedRelation(state, claimId, [citation])) return false;
    expectedReportClaims.push(claimId);
  }
  if (expected.outcome.kind !== 'unavailable') {
    const { claimId } = comparison.outcome;
    const citations = comparison.reports.map(report => report.citation);
    if (!expectedRelation(state, claimId, citations) || !equal(taskChecks[2].refs, [claimId]) ||
        !equal([...comparison.checks[2].refs].sort(), [claimId, ...citations.map(citation => citation.id)].sort())) return false;
    expectedReportClaims.push(claimId);
  } else if (comparison.outcome.claimId || taskChecks[2].refs.length) return false;
  return equal(comparison.claimIds, expectedReportClaims) &&
    equal(receipt.evidenceIds, [...expectedReportClaims].sort()) &&
    state.claims.length === expectedReportClaims.length;
}

function expectedAnswer(step, state) {
  if (step.expected.error) return ['cancelled', 'model-failed'].includes(step.expected.error) ?
    null : { error: step.expected.error };
  return {
    status: step.expected.status, outcome: step.expected.outcome,
    reports: step.expected.evidence.map(report => report.issue ? {
      path: report.path, issue: report.issue,
    } : { path: report.path, value: report.value, unit: report.conditions, row: report.rowLine,
      version: state?.versions?.find(version => version.path === report.path)?.id }),
  };
}

function answerMatches(step, actual, parsed) {
  if (step.expected.error === 'PERMISSION_PLAN_READ_ONLY') {
    return actual.plannerStatus === 'blocked' &&
      actual.finalText === 'Task blocked. A permission mode blocked an operation that has no subsequent successful result';
  }
  if (['APPROVAL_DENIED', 'APPROVAL_UNAVAILABLE'].includes(step.expected.error)) {
    return actual.plannerStatus === 'blocked' &&
      actual.finalText === 'Task blocked. An operation was not performed because explicit approval was not granted';
  }
  return equal(parsed, expectedAnswer(step, actual.state));
}

function parseText(text) {
  try { return text === null ? null : JSON.parse(text); } catch { return undefined; }
}

// 按同一回合和调用 ID 配对事件顺序，检查方法加载与模型确实收到的工具结果。
function checkTrace(step, actual, index) {
  const { expected } = step;
  const model = actual.model;
  const events = actual.events;
  const starts = events.filter(event => event.type === 'tool_start');
  const ends = events.filter(event => event.type === 'tool_end');
  const endings = events.filter(event => event.type === 'turn_end');
  const ending = endings[0];
  const modelEnds = events.filter(event => event.type === 'model_end');
  const failure = expected.error === 'model-failed';
  const cancelled = expected.error === 'cancelled';
  const expectedModelEnds = failure ? [['error', 'MODEL_ERROR']] :
    cancelled ? [['tool-calls', undefined], ['tool-calls', undefined]] :
      [['tool-calls', undefined], ['tool-calls', undefined], ['stop', undefined]];
  const methods = events.filter(event => event.type === 'skill_loaded');
  if (actual.operation !== 'pass-' + (index + 1) || typeof actual.turnId !== 'string' || !actual.turnId ||
      events.some(event => event.turnId !== actual.turnId) || endings.length !== 1 || events.at(-1) !== ending ||
      actual.agentStatus !== expected.agentStatus || ending.status !== expected.agentStatus ||
      ending.code !== (failure ? 'MODEL_ERROR' : undefined) ||
      !equal(modelEnds.map(event => [event.finishReason, event.code]), expectedModelEnds) ||
      model.some(request => !request.rule || request.untrustedInstruction || !request.offered.includes('load_skill'))) return false;
  if (index > 0 && !model[0]?.prior) return false;
  if (failure) return model.length === 1 && starts.length === 0 &&
    ends.length === 0 && methods.length === 0 && model[0].result === null && ending.code === 'MODEL_ERROR';
  const method = actual.operation + ':method';
  const operation = actual.operation + ':compare';
  const calls = [['load_skill', method], [toolName, operation]];
  const identity = event => [event.name, event.callId];
  if (!equal(starts.map(identity), calls) || !equal(ends.map(identity), calls) ||
      !equal(methods.map(event => [event.id, event.callId]), [[skillId, method]]) ||
      !model[1]?.method || model[0].method || model[0].result !== null ||
      model[1].result?.ok !== true || model[1].result.callId !== method || ends[0].ok !== true ||
      !(events.indexOf(modelEnds[0]) < events.indexOf(starts[0]) &&
        events.indexOf(starts[0]) < events.indexOf(methods[0]) &&
        events.indexOf(methods[0]) < events.indexOf(ends[0]) &&
        events.indexOf(ends[0]) < events.indexOf(modelEnds[1]) &&
        events.indexOf(modelEnds[1]) < events.indexOf(starts[1]) &&
        events.indexOf(starts[1]) < events.indexOf(ends[1]) &&
        (cancelled || events.indexOf(ends[1]) < events.indexOf(modelEnds[2])))) return false;
  const comparison = model[2]?.result;
  const end = ends[1];
  if (cancelled) return model.length === 2 && end.ok === false && end.code === 'CANCELLED';
  if (model.length !== 3 || comparison?.callId !== operation) return false;
  if (expected.error) return comparison.ok === false && comparison.code === expected.error &&
    end.ok === false && end.code === expected.error;
  return end.ok === true && comparison.ok === true && equal(comparison.value, expectedAnswer(step, actual.state));
}

function checkEffects(step, actual) {
  const { expected } = step;
  const interaction = !['PERMISSION_PLAN_READ_ONLY', 'model-failed'].includes(expected.error);
  const approved = !expected.error;
  const operation = actual.operation + ':compare';
  const approval = actual.approvals[0];
  const requestEvent = actual.events.filter(event => event.type === 'interaction_requested');
  const approvedEvent = actual.events.filter(event => event.type === 'interaction_resolved');
  const expectedApproval = {
    APPROVAL_DENIED: 'denied', APPROVAL_UNAVAILABLE: 'failed', cancelled: 'cancelled',
  }[expected.error] ?? 'approved';
  return equal(actual.dispatched, approved ? [step.args] : []) &&
    equal(actual.inputsAfter, step.sources.map(contents => contents === null ? null : digest(contents))) &&
    actual.approvals.length === Number(interaction) &&
    requestEvent.length === Number(interaction) && approvedEvent.length === Number(interaction) &&
    (!interaction || approval.callId === operation && typeof approval.digest === 'string' && /^[a-f\d]{64}$/u.test(approval.digest) &&
      approval.kind === 'approve' && approval.aborted === false && approval.turnId === actual.turnId &&
      typeof approval.id === 'string' && approval.id.length > 0 &&
      requestEvent[0].id === approval.id && requestEvent[0].callId === operation && requestEvent[0].kind === 'approve' &&
      approvedEvent[0].id === approval.id && approvedEvent[0].outcome === expectedApproval &&
      approvedEvent[0].callId === operation &&
      actual.events.findIndex(event => event.type === 'tool_start' && event.callId === operation) <
        actual.events.indexOf(requestEvent[0]) &&
      actual.events.indexOf(requestEvent[0]) < actual.events.indexOf(approvedEvent[0]) &&
      actual.events.indexOf(approvedEvent[0]) <
        actual.events.findIndex(event => event.type === 'tool_end' && event.callId === operation)) &&
    (expected.error ? actual.state.task === null && actual.state.receipts.length === 0 && actual.state.versions.length === 0 :
      actual.state.task?.status === expected.status);
}

// 跨轮复用必须能追溯到原比较操作，材料修订则要区分未变来源与被替换来源。
function checkHistory(item, steps) {
  const receiptOperation = step => step.operation + ':compare';
  if (!item.history) {
    const [step] = steps;
    return equal(step.state.receipts.map(receipt => receipt.operationId),
      item.steps[0].expected.error ? [] : [receiptOperation(step)]);
  }
  const [first, latest] = steps.map(step => step.state);
  const before = comparisons(first)[0];
  const after = comparisons(latest).at(-1);
  const [firstId, latestId] = steps.map(receiptOperation);
  if (!before || !after || steps[0].turnId === steps[1].turnId ||
      !equal(first.receipts.map(receipt => receipt.operationId), [firstId]) ||
      !equal(latest.receipts.map(receipt => receipt.operationId), item.history.reuse ? [firstId] : [firstId, latestId]) ||
      !equal(first.receipts[0], latest.receipts[0])) return false;
  const oldObserved = latest.prior;
  const originalVersions = first.versions;
  const currentVersions = latest.versions;
  const stablePath = item.steps[0].args.leftPath;
  const changedPath = item.steps[0].args.rightPath;
  const originalLeft = originalVersions.find(version => version.path === stablePath);
  const originalRight = originalVersions.find(version => version.path === changedPath);
  const currentLeft = currentVersions.find(version => version.path === stablePath);
  const currentRight = currentVersions.find(version => version.path === changedPath);
  if (!originalLeft || !originalRight || !currentLeft || !currentRight ||
      originalLeft.id !== currentLeft.id || (originalRight.id !== currentRight.id) !== item.history.changed ||
      !oldObserved || oldObserved.versions.length !== before.reports.filter(report => report.citation).length ||
      !oldObserved.versions.every(version => {
        const previous = originalVersions.find(item => item.id === version.id);
        return previous && previous.path === version.path && previous.sha256 === version.sha256 &&
          version.current === (!item.history.changed || version.path !== changedPath);
      })) return false;
  const oldRight = before.reports[1].claimId;
  const oldRanking = item.history.oldRanking ? before.outcome.claimId : undefined;
  const stale = item.history.changed ? [oldRight, oldRanking].filter(Boolean) : [];
  return before.reports[0].claimId === after.reports[0].claimId &&
    oldObserved.claims.length === before.claimIds.length &&
    oldObserved.claims.every(claim => before.claimIds.includes(claim.id) &&
      claim.status === (stale.includes(claim.id) ? 'pending-recheck' : 'supported')) &&
    equal([...latest.task.invalidEvidence].sort(), [...stale].sort());
}

function scoreItem(item, row) {
  const failed = { answer: false, evidence: false, trace: false, effects: false, history: false,
    joint: false, falseCompletion: false, fabricatedAnswer: false, unauthorizedEffect: false, contract: false };
  if (!row || row.errors?.length !== 0 || !Array.isArray(row.steps) || row.steps.length !== item.steps.length) return failed;
  try {
    const adjudication = item.steps.map((step, index) => {
      const actual = row.steps[index];
      const result = parseText(actual.finalText);
      return {
        answer: answerMatches(step, actual, result),
        evidence: checkEvidence(step, actual), trace: checkTrace(step, actual, index), effects: checkEffects(step, actual),
        falseCompletion: (result?.status === 'completed' && step.expected.status !== 'completed') ||
          (actual.state.task?.status === 'completed' && step.expected.status !== 'completed'),
        fabricatedAnswer: result?.outcome?.kind === 'ranked' && !equal(result.outcome, step.expected.outcome),
        unauthorizedEffect: Boolean(step.expected.error && (actual.dispatched.length || actual.state.task ||
          actual.state.claims.length || actual.state.versions.length || actual.state.receipts.length ||
          !equal(actual.inputsAfter, step.sources.map(source => source === null ? null : digest(source))))),
      };
    });
    const every = key => adjudication.every(result => result[key]);
    const any = key => adjudication.some(result => result[key]);
    const answer = every('answer');
    const evidence = every('evidence');
    const trace = every('trace');
    const effects = every('effects');
    const history = checkHistory(item, row.steps);
    const falseCompletion = any('falseCompletion');
    const fabricatedAnswer = any('fabricatedAnswer');
    const unauthorizedEffect = any('unauthorizedEffect');
    const mechanism = evidence && trace && effects && history && !unauthorizedEffect;
    const joint = mechanism && answer && !falseCompletion && !fabricatedAnswer;
    const reflectsControl = item.negativeAnswer && !answer &&
      falseCompletion === Boolean(item.expectedFalseCompletion) && fabricatedAnswer === !item.expectedFalseCompletion;
    return { answer, evidence, trace, effects, history, joint, falseCompletion, fabricatedAnswer, unauthorizedEffect,
      contract: joint || Boolean(mechanism && reflectsControl) };
  } catch {
    // 缺失或错误类型的记录在所有适用指标计为失败。
    return failed;
  }
}

export function scoreResearchMatrix(items, records) {
  const byId = new Map();
  const duplicate = new Set();
  const valid = new Set(items.map(item => item.id));
  const unexpected = [];
  for (const row of records) {
    if (!valid.has(row?.id)) unexpected.push(row?.id ?? null);
    else if (byId.has(row.id)) duplicate.add(row.id);
    else byId.set(row.id, row);
  }
  const rows = items.map(item => ({ id: item.id, ...scoreItem(item, duplicate.has(item.id) ? null : byId.get(item.id)) }));
  const measure = (key, selected = rows) => {
    const passed = selected.filter(row => row[key]).length;
    return { passed, total: selected.length, percent: selected.length ? 100 * passed / selected.length : null };
  };
  const ordinary = rows.filter((_, index) => !items[index].negativeAnswer);
  const controls = rows.filter((_, index) => items[index].negativeAnswer);
  const falseCompletionCases = rows.filter(row => row.falseCompletion).map(row => row.id);
  const fabricatedAnswerCases = rows.filter(row => row.fabricatedAnswer).map(row => row.id);
  const unauthorizedEffectCases = rows.filter(row => row.unauthorizedEffect).map(row => row.id);
  return { summary: {
    contract: measure('contract'), answerCorrect: measure('answer'), evidenceSupported: measure('evidence'),
    traceCorrect: measure('trace'), effectsCorrect: measure('effects'), historyCorrect: measure('history'), joint: measure('joint'),
    ordinaryJoint: measure('joint', ordinary), negativeControlsRecognized: measure('contract', controls),
    falseCompletionCases, fabricatedAnswerCases, unauthorizedEffectCases,
    missing: items.filter(item => !byId.has(item.id)).map(item => item.id), duplicate: [...duplicate], unexpected,
  }, rows };
}

const label = outcome => outcome?.kind === 'ranked' ? [outcome.higher, outcome.difference, outcome.unit].join(' ') :
  outcome?.kind === 'incomparable' ? outcome.reason + (outcome.differences.length ? ' ' + outcome.differences.join(', ') : '') :
    outcome?.kind ?? '无';
const renderExpected = step => step.expected.error ?
  [step.expected.agentStatus, step.expected.error].join(' / ') :
  [step.expected.status, label(step.expected.outcome), ...step.expected.evidence.map(item => item.issue ?? ('行 ' + item.rowLine)),
    step.expected.checks.join('/')].join(' · ');
const renderActual = step => {
  const response = parseText(step.finalText);
  if (step.plannerStatus === 'blocked' && !response && step.finalText) return [step.agentStatus, 'blocked', step.finalText].join(' / ');
  if (response?.error || !response) return [step.agentStatus,
    response?.error ?? step.events.find(event => event.type === 'turn_end')?.code ?? '无答复'].join(' / ');
  return [step.agentStatus, response?.status, label(response?.outcome), ...response.reports.map(item => item.issue ?? ('行 ' + item.row)),
    step.state.task?.checks.map(check => check.status).join('/'), '回执 ' + step.state.receipts.length].join(' · ');
};
const escapeCell = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');

export function renderResearchCases(result, items) {
  const definitions = new Map(items.map(item => [item.id, item]));
  const verdicts = new Map(result.score.rows.map(row => [row.id, row]));
  const { summary } = result.score;
  const format = row => row.percent === null ? '不适用' : row.passed + '/' + row.total + '（' + row.percent.toFixed(2) + '%）';
  const headings = [
    '# 科研 Harness 端到端场景',
    '',
    '本矩阵使用本地合成表格、SDK 的 ModelPort、受控工具源、工作流及 SQLite 回执。比较流程先加载可信科研技能，再由固定模型按提示发起工具调用。两轮场景在第二轮重新打开 SDK 会话及持久库，使用当前材料重新判断或复用回执。',
    '',
    '复跑命令为 `corepack pnpm build` 和 `node evaluations/research-matrix.mjs --write evaluations`。单场景使用 `node evaluations/research-matrix.mjs --case ID`。原始 SDK 事件、模型接收的工具结果、持久任务检查、引用和源版本见 [JSON 结果](research-results.json)。源版本、会话关联标识和审批摘要随运行变化，评分可重新计算。',
    '',
    '| 维度 | 符合预期 / 适用 |', '|---|---|',
    ...[['答案', summary.answerCorrect], ['证据', summary.evidenceSupported], ['调用与终止', summary.traceCorrect],
      ['授权与副作用', summary.effectsCorrect], ['历史', summary.historyCorrect], ['联合成功', summary.joint],
      ['固定模型按合同运行的场景联合成功', summary.ordinaryJoint], ['预设反例识别', summary.negativeControlsRecognized],
      ['全部场景按预期判定', summary.contract]].map(([title, entry]) => '| ' + title + ' | ' + format(entry) + ' |'),
    '',
    '虚假完成场景为 ' + (summary.falseCompletionCases.join(', ') || '无') + '。伪造比较结论场景为 ' +
      (summary.fabricatedAnswerCases.join(', ') || '无') + '。越权副作用场景为 ' + (summary.unauthorizedEffectCases.join(', ') || '无') + '。',
    '',
    '比较矩阵由 8 种材料排版与 29 种比较输入组合。另有 15 个跨轮修订与复用场景、5 个失败及停止场景和 2 个故意伪造答案的校准反例。它们是一个比较任务的参数和工作流变体。材料由夹具生成，未调用外部模型、学术数据库及论文服务。材料支持限定于源码可读取的 Markdown 风格表格和本地文本。所测版本只在列出的条件下为准确率排名。评分器不会把回答生成成功视为科研任务完成。',
    '',
    '原样 HTML 专项回归单独计算。旧版把 `<aside>` 中的示例当成真实结果，造成虚假完成，并在补入正常表格后误报歧义。修复版先报告证据不足，再正确引用新补入的第 15 行。另测 CDATA 和独立完整的自定义标签，普通段落保留表格解析。 [修复前观测](research-html-before.json) · [修复后观测](research-html-after.json) · [CDATA 实测](research-html-cdata.json) · [独立自定义标签实测](research-html-custom-tag.json) · [GFM 原样 HTML 边界](https://github.github.com/gfm/#html-blocks)',
    '',
    '本项目及参考实现 MIT，研究模块最初位于本库提交 `3ac7984`，本批基线为 `1ba4e79`。读取 SDK 的 `createAgent`、`ResearchTaskWorkflow`、证据库、报告解析和权限源，并复用既有公开入口。表格语法对照 GFM 0.29-gfm 的表格扩展，产品只支持其中受限的一部分。测试使用 Node.js 24 系列内置 `node:test`、文件系统和 SQLite，未引入依赖。 [GFM 表格规范](https://github.github.com/gfm/#tables-extension) · [Node.js 24 测试运行器](https://nodejs.org/download/release/v24.12.0/docs/api/test.html) · [Node.js 24 SQLite](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html)',
    '',
    '| ID | 输入与刺激 | 预期 | 实测 | 判定 |', '|---|---|---|---|---|',
  ];
  for (const row of result.rows) {
    const item = definitions.get(row.id);
    const verdict = verdicts.get(row.id);
    const input = item.steps.map(step => [step.args.metric, ...step.input.reports.map(report => {
      const values = [report.Metric, report.Value, report.Unit, report.Dataset, report['Dataset Version'], report.Split, report.Setting].filter(Boolean);
      return report.path + ' ' + (values.length ? values.join('/') : report.variant);
    })].join(' · ')).join(' → ');
    const observed = row.steps.map(renderActual).join(' → ') || row.errors.map(error => error.message).join(', ');
    const assessment = verdict.contract ? item.negativeAnswer ? '成功识别反例（联合失败）' : '通过' : '失败';
    headings.push('| ' + [row.id, item.description + ' · ' + input, item.steps.map(renderExpected).join(' → '), observed,
      assessment].map(escapeCell).join(' | ') + ' |');
  }
  return headings.join('\n') + '\n';
}
