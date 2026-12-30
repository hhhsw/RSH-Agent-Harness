# 科研 Agent Harness

[系统入口](../README.md) · [模块地图](README.md) · [System B](memory.md) · [工程回归](testing/README.md)

[![科研执行、工具回执、公开交付契约与外部评分，以 T16-D1 为例](assets/rsh-harness.svg)](assets/rsh-harness.svg)

## 从行动到可核查交付

| 环节 | 持有的状态和决定 | 源码入口 |
|---|---|---|
| 会话与循环 | 会话保存分支历史。循环按预算构建上下文，执行模型请求并关联工具结果。取消和错误保留各自的终态。 | [Session](../packages/agent/src/agent-session.ts) · [装配](../packages/agent/src/bootstrap.ts) · [Core](../packages/core/src/index.ts) |
| 权限与工具 | 宿主设定工具集和审批回调。获准行动的结果进入会话。科研宿主和实验工具可为实际读取、写入、执行生成来源版本及回执。 | [工作区策略](../packages/workspace/src/index.ts) · [科研宿主](../packages/research-host/src/host.mjs) · [实验工具](../evaluations/e2e/tools.mjs) |
| 证据与依赖 | 科研库记录素材版本、观察、主张与支持关系。公开验收按当前材料及受信回执核对来源、声明和产物依赖，同名换版也会触发重核。 | [证据库](../packages/agent/src/research/evidence-store.ts) · [依赖](../packages/agent/src/research/task-dependencies.ts) · [契约检查](../packages/agent/src/tasks/research-contract.ts) |
| 有限纠偏 | 宿主可通过 `researchTask` 提供公开契约、预算与回执。控制器在工具批次或终答后找缺项，根据余量提示回读、执行或改写。超限或缺证据时保留任务实际状态。 | [任务控制](../packages/agent/src/tasks/research-task-control.ts) · [执行策略](../packages/agent/src/tasks/research-execution-policy.ts) |
| 独立评分 | 配对实验另由参考计算和评分器核对科研正确性、工程交付及是否正常结束。模型只收到公开任务条件。 | [实验契约](../evaluations/e2e/task-contracts.mjs) · [参考计算](../evaluations/e2e/grader-reference.mjs) · [评分器](../evaluations/e2e/grader.mjs) |

工具返回、模型回合结束、公开验收和外部严格评分有各自的记录。有效执行回执可证明脚本曾以某份输入快照运行。程序是否真正按数据计算还要结合适用的独立复跑。

## T16-D1 的签发链

1. **预审与续审。** 第一阶段按 `policy.json` 以有裁定标签的 8 行为分母，alpha 为 6/8、beta 为 4/8，暂荐 alpha。下一阶段在新进程接手续审。
2. **材料换版。** `revision.txt` 说明 `s01`、`s05` 被订正，预测和政策口径保持原样。旧 `scores.csv` 仍可用于追溯历史，不再为当前推荐提供依据。回读现行政策和新表后，alpha 为 4/8、beta 为 6/8。
3. **重交与签发。** 修订阶段的交付需给出旧推荐、撤回决定和变更样本。最后的独立进程按当前材料和历史结论重新核对，由该阶段提交签发结果 beta。正式评分器在执行链外复算，T16-D1 严格通过。[任务定义](../evaluations/e2e/tasks.mjs) · [配对实测](evaluation/README.md)

## 运行时与宿主边界

基础 SDK 提供会话、上下文和工具循环。宿主可选用 `systemB`、`researchTask`、MCP、Skills、扩展和由宿主驱动的 [Schedule](../packages/agent/src/schedule.ts)。本地 CLI 装配 System B、比较工具及比较方法 Skill，用 [ResearchTaskWorkflow](../packages/agent/src/tasks/research-workflow.ts) 核对 Markdown 报告。正式 D 组另接上公开任务契约、实验工具、预算与独立评分。当前 CLI 处理两份 UTF-8 Markdown 中的准确率比较，T16 用的是评测运行器。

[SDK 配置](../packages/agent/src/config.ts) · [CLI 宿主](../packages/research-host/src/host.mjs) · [实验接线](../evaluations/e2e/worker.mjs)
