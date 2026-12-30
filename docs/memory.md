# System B 长期记忆

[整体与执行](architecture.md) · [工程回归](testing/README.md) · [配对实测](evaluation/README.md)

[![记忆从授权提取到治理、复核与跨会话投影，以 T16-D1 为例](assets/rsh-memory.svg)](assets/rsh-memory.svg)

## 提取、裁决与投影

| 步骤 | 决定与记录 | 源码入口 |
|---|---|---|
| 提议与授权 | 主 Agent 提出保留或修正的目的和材料。宿主核准范围，绑定会话、请求与来源版本。没有提议或授权时没有受准提取。 | [会话接入](../packages/agent/src/system-b.ts) |
| 只读提取 | 独立调用在授权范围内返回可为空的候选和出处。宿主复核来源和返回格式。截断、无效结构及越权引用不能写入。 | [提取](../packages/memory/src/system-b/extraction.ts) · [候选契约](../packages/memory/src/system-b/extraction-contract.ts) |
| 治理与提交 | 候选经过范围校验、过滤、脱敏、去重与冲突处理，形成提交、待审或拒绝回执。待审内容不投影。操作号用于查询和对账，置信类别与科研验证状态分别记录。 | [治理](../packages/memory/src/system-b/governance.ts) · [存储](../packages/memory/src/system-b/store.ts) |
| 跨会话使用 | 先按作用域、状态和来源约束筛选，再按相关性与预算选择可进入下一请求的条目。能召回、已发送和交付中可核对的引用各有证据。 | [会话投影](../packages/agent/src/system-b.ts) · [实验引用核查](../evaluations/e2e/memory-citation.mjs) |

## T16-D1 的换版与保守边界

任务用 `scores.csv` 算当前准确率，`policy.json` 规定只计入已裁定标签。换表后，旧 alpha 推荐及其数值只供历史追溯。独立绑定未变来源的规则有机会继续投影。T16-D1 中一条已提交的资格规则同时绑定了规则和分数表，复核后未进入第三阶段可定位的出站上下文。模型回读未变的 `policy.json` 与新表，交付撤回 alpha、改荐 beta 的报告。这个观察记录了有效规则被连带抑制的代价。记忆对最终判断的独立贡献仍未知。[实测与口径](evaluation/README.md)

源变更由宿主传入 `refreshEvidence`。整份绑定可以触发依赖退役或重检。片段保留要求可信定位与不变性检查。CSV 使用唯一行 ID 并校验行内容。JSON 子路径要考虑同级单位与限定条件，需由可信宿主明确哪些字段可独立解释。跨项依赖按作用域、标识与版本核对。范围不清或来源不可核对时，相关条目退出投影。[证据刷新](../packages/memory/src/system-b/store.ts) · [片段定位](../packages/memory/src/system-b/fragments.ts) · [候选依据检查](../packages/memory/src/system-b/evidence.ts)

## 存储与恢复

每个作用域以 Markdown 保存正式正文，以 `audit.jsonl` 保存治理事务，以 `manifest.sqlite` 保存清单、回执与 FTS5 索引。持久化按作用域串行，用事务记录重放、对账与隔离孤儿文件。备份和迁移前停止写者并一并保留正文、治理日志与清单。恢复时先核对来源、作用域、条目版本和回执，再允许新的写入。[仓储实现](../packages/memory/src/system-b/repository.ts) · [演化与恢复回归](../tests/local-memory/system-b-evolution.test.mjs)
