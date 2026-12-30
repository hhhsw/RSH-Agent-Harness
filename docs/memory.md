<a name="system-b-长期记忆"></a>

# RSH Provenance 技术说明

[整体与执行](architecture.md) · [工程回归](testing/README.md) · [配对实测](evaluation/README.md)

[![RSH Provenance 的授权提取、裁决、依赖演化与安全召回](assets/rsh-memory.svg)](assets/rsh-memory.svg)

RSH Provenance 是原 System B 的公开名称。宿主可通过 `AgentOptions.systemB` 选择接入，现有 API 继续使用 `SystemB` 相关标识。[SDK 配置](../packages/agent/src/config.ts) · [记忆 API](../packages/memory/src/index.ts)

## 提取、裁决与投影

| 步骤 | 决定与记录 | 源码入口 |
|---|---|---|
| 提议与授权 | 主 Agent 提出保留或修正的目的和材料。宿主核准范围，绑定会话、请求与来源版本。没有提议或授权时没有受准提取。 | [会话接入](../packages/agent/src/system-b.ts) |
| 只读提取 | 独立调用在授权范围内返回可为空的候选和出处。宿主复核来源和返回格式。截断、无效结构及越权引用不能写入。 | [提取](../packages/memory/src/system-b/extraction.ts) · [候选契约](../packages/memory/src/system-b/extraction-contract.ts) |
| 治理与提交 | 候选经过范围校验、过滤、脱敏、去重与冲突处理，形成提交、重复、待审或拒绝回执。重复回执指向已有条目，待审内容不投影。操作号用于查询和对账，置信类别与科研验证状态分别记录。 | [治理](../packages/memory/src/system-b/governance.ts) · [存储](../packages/memory/src/system-b/store.ts) |
| 跨会话使用 | 先按作用域、状态和来源约束筛选，再按相关性与预算选择可进入下一请求的条目。能召回、已发送和交付中可核对的引用各有证据。 | [会话投影](../packages/agent/src/system-b.ts) · [实验引用核查](../evaluations/e2e/memory-citation.mjs) |

## 分数表更正后如何处理旧记忆

更正两条标签后，旧分数和原先对 alpha 的推荐只供追溯。实测中，一条关于哪些样本可计分的记忆同时引用了评分规则和旧分数表。分数表换版时，RSH Provenance 暂停使用整条记忆，仍有效的计分规则也随之退出后续请求。Agent 重新读取 `policy.json` 和更新后的 `scores.csv` 后，撤回对 alpha 的推荐并改为推荐 beta。独立引用未变来源的记忆，经核实后可以继续使用。[实测与评分方法](evaluation/README.md)

源变更由宿主传入 `refreshEvidence`。整份绑定可以触发依赖退役或重检。片段保留要求可信定位与不变性检查。CSV 使用唯一行 ID 并校验行内容。JSON 子路径要考虑同级单位与限定条件，需由可信宿主明确哪些字段可独立解释。跨项依赖按作用域、标识与版本核对。范围不清或来源不可核对时，相关条目退出投影。[证据刷新](../packages/memory/src/system-b/store.ts) · [片段定位](../packages/memory/src/system-b/fragments.ts) · [候选依据检查](../packages/memory/src/system-b/evidence.ts)

## 存储与恢复

每个作用域以 Markdown 保存正式正文，以 `audit.jsonl` 保存治理事务，以 `manifest.sqlite` 保存清单、回执与 FTS5 索引。持久化按作用域串行，用事务记录重放、对账与隔离孤儿文件。备份和迁移前停止写者并一并保留正文、治理日志与清单。恢复时先核对来源、作用域、条目版本和回执，再允许新的写入。[仓储实现](../packages/memory/src/system-b/repository.ts) · [演化与恢复回归](../tests/local-memory/system-b-evolution.test.mjs)
