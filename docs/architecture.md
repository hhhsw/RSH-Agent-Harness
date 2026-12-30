<a name="科研-agent-harness"></a>

# RSH Harness 技术说明

[系统入口](../README.md) · [模块地图](README.md) · [RSH Provenance](memory.md) · [工程回归](testing/README.md)

[![从 Agent 行动到交付验收与反馈闭环](assets/rsh-harness.svg)](assets/rsh-harness.svg)

## 从行动到可核查交付

| 环节 | 持有的状态和决定 | 源码入口 |
|---|---|---|
| 会话与循环 | 会话保存分支历史。循环按预算构建上下文，执行模型请求并关联工具结果。取消和错误保留各自的终态。 | [Session](../packages/agent/src/agent-session.ts) · [装配](../packages/agent/src/bootstrap.ts) · [Core](../packages/core/src/index.ts) |
| 权限与工具 | 宿主设定工具集和审批回调。获准行动的结果进入会话。科研宿主和实验工具可为实际读取、写入、执行生成来源版本及回执。 | [工作区策略](../packages/workspace/src/index.ts) · [科研宿主](../packages/research-host/src/host.mjs) · [实验工具](../evaluations/e2e/tools.mjs) |
| 证据与依赖 | 科研库记录素材版本、观察、主张与支持关系。公开验收按当前材料及受信回执核对来源、声明和产物依赖，同名换版也会触发重核。 | [证据库](../packages/agent/src/research/evidence-store.ts) · [依赖](../packages/agent/src/research/task-dependencies.ts) · [契约检查](../packages/agent/src/tasks/research-contract.ts) |
| 有限纠偏 | 宿主可通过 `researchTask` 提供公开契约、预算与回执。控制器在工具批次或终答后找缺项，根据余量提示回读、执行或改写。超限或缺证据时保留任务实际状态。 | [任务控制](../packages/agent/src/tasks/research-task-control.ts) · [执行策略](../packages/agent/src/tasks/research-execution-policy.ts) |
| 独立评分 | 配对实验另由参考计算和评分器核对科研正确性、工程交付及是否正常结束。模型只收到公开任务条件。 | [实验契约](../evaluations/e2e/task-contracts.mjs) · [参考计算](../evaluations/e2e/grader-reference.mjs) · [评分器](../evaluations/e2e/grader.mjs) |

工具返回、模型回合结束、公开验收和外部严格评分有各自的记录。有效执行回执可证明脚本曾以某份输入快照运行。程序是否真正按数据计算还要结合适用的独立复跑。

## 标签更正后如何复核推荐

1. **先给出建议。** 实测时，Agent 按 `policy.json` 只给标签已确认的 8 条样本计分。alpha 预测正确 6 条，beta 预测正确 4 条，初步推荐 alpha。后续进程接手时继续核对这份建议。
2. **更正后重算。** 用新版本的 `scores.csv` 替换旧表，`revision.txt` 记录两条标签的更正。Agent 重读评分规则，用新旧两份表分别计算。更正后的结果是 alpha 4/8、beta 6/8。
3. **确认新推荐。** 修订报告说明哪些样本发生了变化、原推荐为何撤回。最后由独立进程核对历史和当前材料并确认 beta，外部评分器复算后判定通过。[任务定义](../evaluations/e2e/tasks.mjs) · [配对实测](evaluation/README.md)

## 运行时与宿主边界

基础 SDK 提供会话、上下文和工具循环。宿主可选用 RSH Provenance、`researchTask`、MCP、Skills、扩展和由宿主驱动的 [Schedule](../packages/agent/src/schedule.ts)。本地 CLI 使用 RSH Provenance、比较工具及比较方法 Skill，以 [ResearchTaskWorkflow](../packages/agent/src/tasks/research-workflow.ts) 核对两份 Markdown 报告中的准确率。标签更正实测通过评测运行器执行，由运行器提供任务要求、实验工具、预算与独立评分。

[SDK 配置](../packages/agent/src/config.ts) · [CLI 宿主](../packages/research-host/src/host.mjs) · [实验接线](../evaluations/e2e/worker.mjs)
