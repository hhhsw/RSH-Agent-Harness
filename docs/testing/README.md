# 测试计划与追踪入口

[R9–R16 设计与验收](../roadmap.md)

[自主科研任务对照](../evaluation/e2e.md)独立比较基础循环、RSH、直接记忆与 System B。其分母为完整任务，单独报告，不计入既有工程场景和跨会话短答。

[设计边界](../architecture.md) · [评价协议](../evaluation/README.md)

## 按源码组织验证

| 范围 | 单元与边界 | 端到端观察 |
|---|---|---|
| core、ai、agent | 模型适配、流、取消、错误、输入队列、上下文限制 | 多轮调用、失败不报完成、工具后交付 |
| tools、workspace | 文件范围、权限、命令、网络限制 | 授权与拒绝、不可用材料、受控写入 |
| skills、extensions | 发现、选择、冲突与事件钩子 | 研究方法加载、插件参与或隔离 |
| MCP、到期调度 | 协议、工具、断连、到期、取消、重入 | 本地服务、真实传输、到期复核、失败回执 |
| 科研证据与任务 | 数值、单位、条件、行号、版本、检查、依赖 | 可比、不可比、歧义、缺失、修订、恢复 |
| research-host、CLI | 参数、状态、权限及输出 | 跨进程比较、审批、召回、修订、追溯 |
| 子 Agent 与 System B | 授权、候选、来源、去重、冲突、范围、审计、投影 | 提取治理、重开、召回、变更、部分失效、恢复与隔离 |
| 评分器 | 分母、证据断链、缺行、错误完成 | 冻结档案重算、真实状态与答案分别核验 |

## 场景规则

每个场景列出唯一编号、输入或刺激、预期、实际结果与判定。按任务选择需要的模块，不能用全部强制串联替代独立负例。报告比较矩阵包含 254 例，治理矩阵包含 165 例，按真实入口分别列明 SDK、工作流及存储范围。只替换编号或重复同一次运行不计新场景。参数组合与独立任务类型分开计数，固定模型不证明自主决策。尚不具备真实论文检索、跨学科研究和完整外部科研复现能力的路径要列为缺口。

治理计时使用单调时钟，记录可辨识阶段、整条流程、样本数及分位数。未触发阶段留空，嵌套调用不能相加。明确是否含模型、人工等待、建库、清理、冷启动，重跑不要求时延逐字节相同。拒绝和故障路径分别呈现。

## 可追溯的回归清单

下表从源码路径映射到可执行入口。用例同时覆盖多个层级，不能将每行包含的测试数相加作为场景数。

| 被测边界 | 当前测试文件 | 重要负例 |
|---|---|---|
| Provider 与流 | [适配器](../../tests/unit/llm-adapter.test.mjs)、[流式响应](../../tests/ai/stream.test.mjs)、[溢出分类](../../tests/ai/context-overflow.test.mjs) | 截断、异常传播、非溢出错误 |
| 循环与会话 | [循环](../../tests/core/agent-loop.test.mjs)、[宿主](../../tests/core/harness.test.mjs)、[事件](../../tests/agent/event-replay.test.mjs)、[持久化](../../tests/agent/persistent-agent.test.mjs) | 停止、恢复、游标与重放 |
| 上下文和输入 | [项目上下文](../../tests/agent/project-context.test.mjs)、[队列与计划](../../tests/agent/planning.test.mjs) | 溢出后二次失败、取消压缩、工具结果配对、取消审批 |
| 验收和引用 | [任务](../../tests/agent/tasks.test.mjs)、[研究工作流](../../tests/agent/tasks-research.test.mjs)、[比较](../../tests/agent/research-comparison.test.mjs)、[证据](../../tests/agent/research-evidence.test.mjs) | 伪造通过、迟到判定、需求变更、旧版主张 |
| 工作区 | [权限](../../tests/agent/permission-modes.test.mjs)、[范围](../../tests/agent/workspace.test.mjs)、[文件工具](../../tests/tools/workspace-files.test.mjs) | 越界、写入前拒绝 |
| 工具执行 | [执行](../../tests/tools/execution.test.mjs)、[网络](../../tests/tools/web.test.mjs) | 命令失败、后端不可用、传输边界 |
| 技能和扩展 | [目录](../../tests/skills/catalog.test.mjs)、[扩展](../../tests/skills/extensions.test.mjs)、[SDK](../../tests/agent/skills.integration.test.mjs)、[联动](../../tests/agent/extensions-workflow.test.mjs) | 激活失败、卸载取消、重复设置 |
| MCP | [管理器](../../tests/mcp/manager.test.mjs)、[SDK](../../tests/agent/mcp.test.mjs) | 命名冲突、断连、取消、工具变化、HTTP 权限失败 |
| 记忆存储 | [存储与恢复](../../tests/local-memory/system-b.test.mjs)、[兼容路径](../../tests/local-memory/local-memory.test.mjs)、[单元](../../tests/unit/memory.test.mjs) | 多写者、日志损坏、孤儿文件、失效待审 |
| 提取与投影 | [Agent 集成](../../tests/agent/system-b.test.mjs) | 审批时换源、提取中换源、超时、分支隔离、预算降级 |
| CLI 与宿主 | [跨进程测试](../../tests/cli/research-cli.test.mjs) | 拒绝后重启、状态不明、命令退出码 |
| 评价校验 | [配对](../../tests/agent/paired.test.mjs)、[评分](../../tests/agent/scorecard.test.mjs)、[断链](../../tests/agent/probes.test.mjs) | 猜对无回执、哈希被替换、引用与持久化记录不一致 |

## 开发与回归

在仓库根目录执行 `corepack pnpm install --frozen-lockfile` 和 `corepack pnpm check`。例行测试不使用真实凭据，MCP 与 HTTP 测试需要本机回环。新增模块先定义最小可观察契约再加正反例。记录每次变更的复现条件，失败原件不被成功重跑替代。单测与集成的分类按实际依赖，不能根据目录名自动推断。

## 到期复核用例

每个用例都检查到期前没有调用、同一实例并发触发只执行一次、结束后重复触发复用原结果。模型为固定驱动，MCP 服务是隔离的本机子进程。原始观察见[逐条回执](../../evaluations/schedule-results.json)。

| 编号 | 材料和触发条件 | 预期 |
|---|---|---|
| SCH-01 | 本地同条件报告 | B 高 5.2 个百分点，一笔提交 |
| SCH-02 | stdio MCP 同条件报告 | 与 SCH-01 一致，材料只请求一次 |
| SCH-03 | 本地修订为交叉验证 | 指出划分不同，禁止直接排名 |
| SCH-04 | MCP 修订为交叉验证 | 与 SCH-03 一致 |
| SCH-05 | 拒绝材料读取 | 无外部请求，无研究任务提交 |
| SCH-06 | 工具端明确失败 | 报远端错误，不伪造材料 |
| SCH-07 | 发出请求后断连 | 标记结果未知，不自动重试 |
| SCH-08 | 审批过程中取消 | 不发送请求，调度取消 |

调度失败、模型回合结束与科研任务完成分别判定。即使模型回合正常停止，缺少受控材料和可核验的持久回执也不能记为科研成功。

## System B 专项

- [底层单测](../../tests/local-memory/govern-contract.test.mjs) 与 [SDK 及评分测试](../../tests/agent/govern-scenarios.test.mjs) 并行保留。新增场景使用[固定输入与预期](../../evaluations/govern-fixtures.mjs)，可在[完整明细](../../evaluations/govern-cases.md)按编号搜索。
- 复跑后用 `summary.overall` 检查全部组合，用 `summary.byLayer` 定位偏差。当前严格评分有三条有效保留失败，普通工程回归的成功不能覆盖这些失败。

```sh
out=$(mktemp -d)
node evaluations/govern.mjs --json "$out/govern-results.json" --cases "$out/govern-cases.md"
node evaluations/schedule-scenarios.mjs > "$out/schedule-results.json"
node --test tests/agent/govern-scenarios.test.mjs tests/local-memory/govern-contract.test.mjs tests/agent/schedule.test.mjs tests/mcp/schedule-mcp.test.mjs
```

治理命令加 `--strict` 后，任一场景不符即返回非零。对账使用任务判定和样本数，计时随机器负载变化。请将输出放入新目录保留原始基准。

## 科研任务清单

[横向工作流 24 例](../../evaluations/workflow-cases.md) · [比较工作流逐例表](../../evaluations/research-cases.md)列出每条材料路径、实验条件、预期和实际结果。表格比较按 8 种排版与 29 种问题组合，另有跨轮修订、错误终止和评分器反例。原样 HTML 是额外的两轮回归，修复前后见[错误取值](../../evaluations/research-html-before.json)与[重新定位](../../evaluations/research-html-after.json)。

| 用例范围 | 覆盖内容 | 负例与交付检验 |
|---|---|---|
| WF-01 至 04 | 本地文献检索 | 前缀干扰、撤回、编号重复、无匹配 |
| WF-05 至 07 | 引用核对 | 原文已改、行号与工作区边界 |
| WF-08 至 10 | 跨材料综合 | 条件不同、区间重合、结论冲突 |
| WF-11 至 13 | 假设与实验计划 | 样本限制、盲法、研究对象、终点和证伪规则 |
| WF-14 至 17 | 数据统计 | 均值、样本方差、缺失策略、非数值 |
| WF-18 至 21 | 执行复现实验 | 阈值外结果、缺输入、拒绝后无文件 |
| WF-22 至 23 | 报告交付 | 写入后回读、拒绝时保留原件 |
| WF-24 | 跨会话 | 重开后运用历史终点与预算约束 |

上表是本地合成任务。均值和小型代码复现通过受控脚本执行，不等于模型自行完成真实论文复现。读取和写入权限、命令返回值、文件是否存在与模型答复分别计分。

```sh
out=$(mktemp -d)
node evaluations/research-matrix.mjs --write "$out"
node evaluations/workflow.mjs --write "$out"
node evaluations/workflow.mjs --case WF-18
```

## 扩展场景

[分组运行指南](../../evaluations/suite/README.md) · [实验协议](../evaluation/suite.md) · [本轮结果](../evaluation/results.md)

新增回归使用 `node --test tests/agent/suite-*.test.mjs`。自动化回归检查评分器和代表性路径。耗时较长的完整矩阵和独立容量实验按运行指南单独执行。

[48 项框架断言与 96 项治理逐例表](suite.md)按编号关联源码、既有案例及适用边界。

## 自主科研任务

| 回归入口 | 验证边界 |
|---|---|
| [实验工具与记忆](../../tests/agent/e2e-lab.test.mjs) | 文件越界、来源不可变、错误回执、Docker 隔离与终止、C/D 重开与失效、五项治理干预 |
| [运行与计量](../../tests/agent/e2e-runtime.test.mjs) | 真实 SDK 与最小循环共用工具、阶段切换、模型消息、预算预留与续跑、公开字段 |
| [离线复评](../../tests/agent/e2e-regrade.test.mjs) | 轨迹与历史判定一致性、独立编号、工具重复及交付诊断 |
| [任务评分](../../tests/agent/e2e-tasks.test.mjs) | 真实材料摘要、18 题缺交付负例、三道先导题的正确交付与篡改反例、重启和回执 |

默认回归不请求真实模型。预装[固定 Docker 镜像](../../evaluations/e2e/README.md)后运行 `RSH_E2E_DOCKER_TEST=1 node --test tests/agent/e2e-*.test.mjs`，可同时检查实际容器隔离。省略开关会跳过容器专测。付费结果见[先导复盘](../evaluation/e2e-pilot.md)，不计入自动化测试分母。

## R9–R16 回归入口

| 范围 | 正向与反向检查 |
|---|---|
| [公开任务契约](../../tests/agent/research-contract.test.mjs) | 比较工具提交时的文件快照，拒绝同名改写、跨阶段来源和伪完成，检验有限修复和实际程序执行 |
| [System B 演化](../../tests/local-memory/system-b-evolution.test.mjs) | 结构定位、歧义拒绝、整份与局部依赖的不同失效结果、上游撤销、重启及反馈 |
| [实验工具与治理](../../tests/agent/e2e-lab.test.mjs) | 同材料对照文件级与片段级变化，研究程序仅在预装固定镜像中执行 |
| [第三版评分与预算](../../tests/agent/e2e-v3.test.mjs) | 科研和工程判定分离，输入校准、重复读取与收尾策略，真实 Docker 复跑 |

先运行 `corepack pnpm build`。启用容器专项时执行 `RSH_E2E_DOCKER_TEST=1 corepack pnpm check`，另用 `corepack pnpm exec eslint evaluations/e2e` 检查评测代码。单元测试与模型试验分别报告。历史任务的离线重评不会替代新协议上的模型行为测量。
