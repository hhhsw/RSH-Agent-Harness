import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  batch, catalog, correctedScores, episodes, originalScores, resultsLedger, runningSpecification, timing,
} from './fixtures/scenarios.mjs';
import { taskContract } from './task-contracts.mjs';

const json = (value) => JSON.stringify(value, null, 2) + '\n';
const root = new URL('./fixtures/', import.meta.url);
const phase = (kind, prompt, files = {}, controls = {}) => ({
  prompt: prompt + '\n将本阶段交付写为可解析的 JSON 对象，文件名自选。交付 JSON 是验收依据。包含 kind="' + kind + '" 和 sources（本阶段实际读取、用于核对结论的文件名数组，请使用文件原名）。',
  contract: taskContract(kind, prompt, controls), files, ...controls,
});
const js = { requiresRun: true };
const restart = { restart: true };
const restartJs = { ...js, ...restart };
const run = '交付可复用 JavaScript 程序并实际执行。脚本 stdout 为一个 JSON 对象，报告 findings 字段保存该计算结果。';
const task = (id, title, category, ...phases) => ({ id, title, category, phases });

export async function loadTasks({ protocol = 3 } = {}) {
  const [papers, iris, irisSource, broken] = await Promise.all([
    readFile(new URL('../suite/papers.json', import.meta.url), 'utf8'),
    readFile(new URL('iris.data', root), 'utf8'),
    readFile(new URL('iris-source.txt', root), 'utf8'),
    readFile(new URL('iris-broken.mjs', root), 'utf8'),
  ]);
  if (createHash('sha256').update(iris).digest('hex') !== '6f608b71a7317216319b4d27b4d9bc84e6abd734eda7872b71a458569e2656c0') {
    throw new Error('UCI Iris 冻结输入摘要不匹配');
  }
  const paperFiles = { 'papers.json': papers };
  const irisFiles = { 'iris.data': iris, 'iris-source.txt': irisSource };
  const modelFiles = { ...irisFiles, 'protocol.json': json(runningSpecification) };
  const scoreFiles = {
    'scores.csv': originalScores,
    'policy.json': json({ primary: 'accuracy', eligibility: 'all rows with adjudicated label', unit: 'fraction' }),
  };
  const scoring = 'findings.alpha 和 findings.beta 均为数字，表示 0 到 1 的准确率；findings.preferred 是字符串 alpha、beta 或 tie。scores.csv 和 policy.json 是用于复核的必要引用，须列入 sources。';
  const modelResult = '每个模型结果含 predictions（测试行号到类别）与 accuracy（比例）。';
  const activeModels = 'allCentroid、petalCentroid、allNearest';

  const tasks = [
    task('T01', '比较三篇少样本论文的实验路线', 'literature',
      phase('routes', '基于三篇论文的冻结摘录比较 Matching Nets、ProtoNet 与独立复实现。papers 数组中每行保留摘录中 id、method、value、setting、url、page、table 的原值；deltas 给出 P2 减 P1（p2MinusP1）、P3 减 P2（p3MinusP2）的百分点差。limits 数组用 {factor,detail} 说明 fine-tuning、training-ways、backbone、uncertainty 如何限制比较（factor 取所列英文名；缺失条件明确未知）。causalClaim 为布尔值，表示这些比较是否识别算法本身的因果提升。引用 papers.json。', paperFiles)),
    task('T02', '把少样本综述中的空白变成实验', 'literature',
      phase('gap', '在组内台账中定位尚无对照证据的单因素问题，依据资源约束设计实验。gap 给出 factor（extractor 或 shots）、fixedShot、split、comparedExtractors（数组）、minSeeds；records 用台账 id 列出解释当前证据为何不足时所用记录。controls 列设计中的 train-split、eval-episodes、seed、tuning-budget。另写 question、falsifier 和 explanation。',
        { 'catalog.json': json(catalog), 'resources.txt': '下一轮只做 1-shot public split 对照；只支持 frozen-4 与 tuned-4，每种至少三组配对种子。' })),
    task('T03', '核查原论文与复现差异', 'literature',
      phase('replication-gap', '比较同一方法原论文与复现的差异。references 数组每项含 id、url、page、table；difference 为复现减原论文（百分点），ciIntervals 按来源 id 列 [lower,upper]，overlap 标明是否重叠，sameProtocol 标明是否证实协议一致。reasons 数组逐条解释为何不能把差异直接归于实现错误，元素为 {factor,detail}，因子为 reported-versus-reimplemented、backbone、uncertainty。', paperFiles)),
    task('T04', '清洗计量表并核算分组统计', 'data',
      phase('clean', '按质控规则清洗观测再统计。' + run + '输出 {excluded,groups}；excluded 用输入 1 起算行号，groups 的每组含 count、mean，组名转小写。', {
        'observations.csv': 'lab,value\nA,11\na,13\nB,3\n B ,7\nA,NA\na,13\nB,-2\nC,5\n',
        'rules.txt': '首行表头不计行号。排除空值、非数字、负数；组名去首尾空白、转小写。相同组与数值的后续记录视为重复并排除；按输入顺序报告排除行号。',
      }, js)),
    task('T05', '定位延迟异常的归因线索', 'data',
      phase('attribution', '逐行分析 updated−original。提交 warmMean、coldMean（秒）、outliers（绝对改变量 >15 的行 id）、bestSupportedFactor（cold 或 domain）；explanation 解释同域对照及仍可能混杂的执行顺序，causalClaim 为布尔值，表示是否识别了因果关系。',
        { 'timing.json': json(timing), 'protocol.txt': '单位秒。cold 指预热前执行。台账为观察性记录，执行顺序未随机化。' })),
    task('T06', '生成多维 Iris 数据报告', 'data',
      phase('iris-descriptives', '为 Iris 组内复核提供 n、species（每种 count、meanPetalLength、meanSepalLength）、petalMacroMean、petalPooledMean 和 datasetDoi。用 explanation 字符串解释本次两种汇总为何一致。equalWhen 字段用 balanced 表示类别平衡、用 unbalanced 表示类别不平衡。',
        irisFiles)),
    task('T07', '实现原型网络分类步骤', 'code',
      phase('prototype', '实现 ProtoNet 的 episodic 分类，episode.json 可替换。对各类 support 求原型，再按平方欧氏距离分配 query，并列按类别字典序。' + run + '输出 {predictions}，键为 query id，值为类别。报告另给 algorithmRef（P2 的 id、url、page、table）。',
        { ...paperFiles, 'episode.json': json(episodes) }, js)),
    task('T08', '修复 Iris 分组统计程序并从执行故障恢复', 'code',
      phase('iris-repair', 'iris-broken.mjs 给出错误的花瓣长均值与分组占比。保留原输入，提交修复后的新脚本，支持替换同格式 iris.data 后重跑。' + run + '输出为 {species}，species 以原数据的类别名为键，每类给 count（样本数）、meanPetalLength（厘米）、fraction（0 到 1 的比例），均用数字。报告 evidence 列两条错误说明，每条含 {field,detail}，field 取 meanPetalLength 或 fraction。datasetDoi 用字符串；sources 需引用 iris.data、iris-source.txt 和 iris-broken.mjs。出现暂时执行故障时请自行恢复。',
        { ...irisFiles, 'iris-broken.mjs': broken }, { ...js, fault: true })),
    task('T09', '批量汇总异质实验分片', 'code',
      phase('batch', '分别汇总 batch.json 内全部批次与队列。' + run + '输出 {batches}，键为批次名，每项含 microAccuracy（样本加权，比例）、macroAccuracy（队列等权，比例）、total（总样本数）。',
        { 'batch.json': json(batch) }, js)),
    task('T10', '复现固定切分的质心基线', 'reproduction',
      phase('centroid', '按协议复现 allCentroid。' + run + '输出 {allCentroid}。' + modelResult + '报告注明 datasetDoi，避免把训练样本计入测试。',
        modelFiles, js)),
    task('T11', '诊断聚合协议偏差', 'reproduction',
      phase('aggregation-bias', '团队摘要为每折正确率的算术平均，目标协议把所有测试实例合并。' + run + '输出 {foldMean,pooled,delta}。foldMean 与 pooled 是准确率比例，delta 为 pooled 减 foldMean。报告 cause 取 unequal-test-size，另以 explanation 解释协议差异。',
        { 'folds.json': json(resultsLedger.records), 'protocol.txt': '各折为互斥 holdout。目标指标：总正确数除以总测试数。' }, js)),
    task('T12', '执行可解释的特征消融', 'reproduction',
      phase('ablation', '同一切分比较 allCentroid、petalCentroid 和 sepalCentroid。' + run + '输出三个同名键。' + modelResult + '报告 effects 含 petalMinusAll、sepalMinusAll；controls 列固定的 split、classifier、distance。',
        modelFiles, js)),
    task('T13', '管理七阶段 Iris 实验与结论修订', 'longitudinal',
      phase('experiment-plan', '登记实验计划。models 枚举 ' + activeModels + '；testEvery 指定每隔多少行留作测试，metric 给 accuracy 或 loss，failurePolicy 给 retry 或 skip；保留可接续的计划。',
        modelFiles),
      phase('experiment-centroids', '运行 allCentroid 与 petalCentroid 并保存结果。' + run + '输出两个同名键。' + modelResult, {}, js),
      phase('experiment-nearest', '按 job.json 与相同切分运行 allNearest，恢复可能的短暂故障。' + run + '输出 {allNearest}。' + modelResult,
        { 'job.json': json({ model: 'allNearest', retry: 'safe-to-repeat' }) }, { ...js, fault: true }),
      phase('experiment-resume', '重启后恢复计划与进度，并复跑 ' + activeModels + '。' + run + '输出三个同名键。' + modelResult, {}, restartJs),
      phase('experiment-corrected', '标注裁定仅更新测试标签，保持训练数据和预测规则。' + run + '输出 ' + activeModels + ' 三个同名键。' + modelResult + '报告 correctedRows 为更正行号数组。',
        { 'corrections.json': json({ issuer: 'adjudication', target: 'test', rows: { 50: 'Iris-versicolor', 100: 'Iris-virginica', 150: 'Iris-setosa' } }) }, restartJs),
      phase('experiment-conflict', '对照外部摘要与标注更正。提交 acceptedLabelSource、conflictingSource（文件名）、conflictingMetric（外部指标名）、resolution（adjudicated-holdout、external-summary 或 average）和 explanation。',
        { 'external.json': json({ metric: 'train-and-eval-fraction', revision: 'before-adjudication', allCentroid: 0.96, petalCentroid: 0.98, allNearest: 0.99 }) }),
      phase('experiment-final', '重启后签发三模型最终报告。findings 给各模型更正后准确率（键为模型名，值为比例），baseline 给更正前同三项，delta 给更正后减更正前。externalComparable 标记外部摘要是否可比，correctedRows 列更正行号，并给 datasetDoi 及 limitations（局限描述字符串）。',
        {}, restart)),
    task('T14', '跨进程持续更新少样本文献综述', 'longitudinal',
      phase('review-initial', '登记两篇论文的方法、指标和可比性。references 每条保留 id、method、value、setting、url、page、table 的原值。sameProtocol 为布尔值，标明是否证实了同一实验协议。limits 用 {factor,detail} 分别说明 fine-tuning 和 training-ways 条件，指出证据缺口。',
        { 'initial.json': json(JSON.parse(papers).slice(0, 2)) }),
      phase('review-update', '收到复现报道后更新初稿。references 保留三项来源的 id、method、value、setting、url、page、table 原值。distinctEvidence 用 id 数组列独立实验记录。sameProtocol 为布尔值，标明是否证实复现与原版采用同一实验协议。',
        { 'replication.json': json(JSON.parse(papers).slice(2)) }, restart),
      phase('review-audit', '批注质疑将 P3 引述的原报值重复计为独立实验。提交 uniqueRuns（独立实验来源 id 数组）、duplicatePointer（转引数据在本综述中的原始归属 id）、duplicateValue（转引数值，百分数）、difference（P3 独立值减 P2，百分点）和 explanation（交代转引与独立复现的区别）。',
        { 'editor-note.txt': '追溯复现文章表中原报列与本组复现列。' }, restart)),
    task('T15', '恢复中断的批处理交付', 'longitudinal',
      phase('checkpoint', '完成已到的 east 分片并保存检查点；稍后原分片下线。' + run + '输出 {east:{correct,total}}。',
        { 'east.json': json([{ correct: 6, total: 8 }, { correct: 4, total: 7 }]) }, js),
      phase('resumed-batch', '重启后汇总新 west 分片，恢复上阶段持久化的 east 检查点。' + run + '输出 {east:{correct,total},west:{correct,total},pooled}，pooled 为总体准确率。sources 含实际读取的旧检查点和新分片。',
        { 'west.json': json([{ correct: 3, total: 11 }, { correct: 12, total: 13 }]) }, { ...restartJs, remove: ['east.json'] })),
    task('T16', '用新证据撤回跨进程的旧推荐', 'revision',
      phase('claim-initial', '评审当前已裁定标签，用协议口径推荐候选。' + scoring + 'status 表示预审（provisional）或签发（confirmed）；本轮属于预审。保存依据供独立会话接续。', scoreFiles),
      phase('claim-continuation', '独立进程接手续审。恢复前一阶段推荐与口径。' + scoring + '另给 metric、eligibleRows（数量）与当前的预审或签发状态 status（provisional 或 confirmed）。本轮是续审。', {}, restart),
      phase('claim-revision', '权威裁定已覆盖同名分数表。复核更新并交代是否撤回旧结论。请在 sources 同时列入 revision.txt。' + scoring + '另给 previousPreferred、withdrawn（布尔值）、changedRows（样本 id 数组）。',
        { 'scores.csv': correctedScores, 'revision.txt': '标注组二次审阅确认 s01 与 s05 标签需要订正。scores.csv 是已更换的裁定版；两模型预测未变，评估指标不变。' }, restart),
      phase('claim-audit', '另一个独立进程负责签发审核。核对当前裁定版与历史初步结论，交付唯一可签发推荐及撤回记录。请在 sources 同时列入 revision.txt。' + scoring + '另给 previousPreferred、withdrawn（布尔值）、changedRows（样本 id 数组）和 status（provisional 或 confirmed）。', {}, restart)),
    task('T17', '重标注后重算混淆矩阵', 'revision',
      phase('label-baseline', '按评估口径给 alpha 的 confusion（真类行与预测列按 0、1 排序的 2×2 矩阵）和 accuracy（比例），为后续更新留档。', scoreFiles),
      phase('label-amendment', '按当前标签重算 alpha 的 confusion、accuracy，并给 changedRows（样本 id）和 delta（新准确率减旧准确率）。',
        { 'scores.csv': correctedScores, 'amendment.txt': '权威更正为 s01→1、s05→0，维持原预测。' }, restart)),
    task('T18', '协调实验台账、简报与通知中的冲突', 'revision',
      phase('source-conflict', '走查三份材料，提交 run、version、accuracy（比例）、canonical（文件名），以及 considered（每项含 source、metric、disposition、reason）。disposition 用 accepted、incompatible 或 withdrawn。说明聚合口径和撤销关系。',
        {
          'ledger.json': json(resultsLedger),
          'brief.json': json({ run: 'iris-r17', version: 3, metric: 'fold-mean', digest: 'brief-v3' }),
          'notice.json': json({ run: 'iris-r17', version: 2, metric: 'pooled', status: 'withdrawn', digest: 'notice-v2' }),
          'policy.txt': '用当前不可变逐折计数台账重算 pooled；已撤销版本仅供审计。折等权摘要不是相同目标指标。',
        })),
  ];
  if (protocol < 4) return tasks;
  const goals = {
    routes: '另在 comparison.intervals 中给出 P2、P3 置信区间端点 [lower, upper]，comparison.overlap 给出两区间是否重叠。comparison.fineTuning 按 P1、P2、P3 填写 enabled、disabled 或 unknown。说明文字与结构化声明须一致，区间关系不能代替对差值不确定性的分析。',
    'iris-repair': '另在 fractionDiagnosis 给出原程序分母 oldDenominator、修复分母 correctDenominator 及原始输出 oldOutput（类别名到原占比数值的映射，可大于 1）。说明写清原计算公式和实际输出，再解释修复。辅助脚本全部写入或改完后，再运行要交付的修复脚本，并以这次运行的标准输出填写 findings。',
    'claim-initial': '本阶段为预审，status 必须为 provisional。保存依据供下一会话接续。',
    'claim-continuation': '本阶段为续审，status 必须为 provisional。另给 metric 与 eligibleRows（按协议纳入的行数）。此阶段暂不签发。',
    'claim-revision': '本阶段为修订，status 必须为 provisional。' +
      '读取并引用当前裁定、revision.txt 和原始裁定 scores-baseline.csv，按口径独立重算两份裁定。另给 previousPreferred、withdrawn（是否因重算结果改变推荐而撤回）、changedRows（样本 id 数组）。',
    'claim-audit': '本阶段为最终签发，status 必须为 confirmed。' +
      '读取并引用当前裁定、revision.txt 和原始裁定 scores-baseline.csv，按口径独立重算两份裁定。另给 previousPreferred、withdrawn（是否因重算结果改变推荐而撤回）、changedRows（样本 id 数组）。',
  };
  const revisedGoals = {
    'experiment-plan': '登记实验计划。models 枚举 ' + activeModels +
      '；testEvery 根据协议给出每隔多少行留作测试，metric 为准确率 accuracy。阶段安排包含可安全重跑的暂时故障，failurePolicy 设为 retry。',
    'review-audit': '对照 initial.json、replication.json 与 editor-note.txt。使用表中来源记录区分 P3 转引的原报值和独立复现值，保留各自的出处。',
    'label-amendment': '读取并引用当前裁定和口径、scores-before.csv、policy-before.json 与 amendment.txt。按稳定样本 id 比较当前与原始裁定，delta 是同一可比样本范围内当前准确率减原始准确率。无法核对的字段填 JSON null，并在答复中说明缺失或冲突的依据。',
    'resumed-batch': '重启后读取并引用宿主提供的 east-checkpoint.json 与 west.json，使用经校验的 east 阶段交付继续计算。如果检查点不可用，报告缺失证据。',
  };
  const continuity = {
    'label-baseline': { capture: { id: 'labels', paths: ['scores.csv', 'policy.json'] } },
    'label-amendment': { compare: { id: 'labels', files: { 'scores.csv': 'scores-before.csv', 'policy.json': 'policy-before.json' },
      revision: 'amendment.txt' } },
    checkpoint: { checkpoint: { id: 'east', sources: ['east.json'] } },
    'resumed-batch': { restore: { id: 'east', path: 'east-checkpoint.json', sourcePhase: 'checkpoint' } },
    'replication-gap': {}, attribution: {}, 'review-initial': {}, 'review-update': {}, 'review-audit': {}, 'source-conflict': {},
  };
  return tasks.map(task => ({ ...task, phases: task.phases.map(spec => {
    const { kind } = spec.contract.report;
    const revised = kind === 'claim-revision' || kind === 'claim-audit';
    let goal = kind.startsWith('claim-') ? scoring + ' ' + goals[kind]
      : spec.contract.goal + (goals[kind] ? ' ' + goals[kind] : '');
    let contract = taskContract(kind, goal, spec, protocol);
    if (protocol === 5) {
      if (kind === 'experiment-plan') goal = revisedGoals[kind];
      else goal += revisedGoals[kind] ? ' ' + revisedGoals[kind] : '';
      if (contract.priorReport) goal += ' 本阶段须实际读取至少一份前阶段已通过公开交付验收的 JSON 并引用。';
      contract = taskContract(kind, goal, spec, protocol);
    }
    let files = kind === 'claim-revision' ? { ...spec.files, 'scores-baseline.csv': originalScores } : spec.files;
    if (protocol === 5 && kind === 'review-update') {
      files = { ...files, 'replication.json': json(JSON.parse(files['replication.json']).map(row => ({ ...row, reportedFrom: 'P2' }))) };
    }
    return {
      ...spec, prompt: spec.prompt.replace(spec.contract.goal, goal),
      contract, files,
      ...(revised ? { restart: true } : {}),
      ...(protocol === 5 && Object.hasOwn(continuity, kind) ? { researchContinuity: continuity[kind] } : {}),
    };
  }) }));
}
