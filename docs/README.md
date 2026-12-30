# RSH 源码导读与开发路线

[运行示例](../README.md#05-quick-start) · [开发与交接](development-process.md) · [工程回归](testing/README.md) · [配对实测](evaluation/README.md)

| 目标 | 阅读顺序 |
|---|---|
| 运行或嵌入 SDK | [最小示例](../examples/minimal-agent/src/index.ts) → [公共 API](../packages/agent/src/index.ts) → [AgentOptions](../packages/agent/src/config.ts) |
| 看一次实际科研交付 | [执行与验收](architecture.md) → [会话装配](../packages/agent/src/bootstrap.ts) → [契约检查](../packages/agent/src/tasks/research-contract.ts) |
| 追查换版后的记忆 | [RSH Provenance](memory.md) → [会话接入](../packages/agent/src/system-b.ts) → [治理存储](../packages/memory/src/system-b/store.ts) |
| 复核配对结果 | [评测报告](evaluation/README.md) → [脱敏复算](../evaluations/paired-ld/recompute.mjs) → [独立评分实现](../evaluations/e2e/grader.mjs) |

## 模块地图

| 模块 | 职责 |
|---|---|
| [CLI](../apps/cli/src/main.mjs)、[research-host](../packages/research-host/src/host.mjs) | 本地报告演示，装配会话、工具、审批与状态查询 |
| [agent](../packages/agent/src/index.ts)、[core](../packages/core/src/index.ts)、[ai](../packages/ai/src/index.ts) | 会话与任务、执行循环与上下文、模型注册与传输 |
| [workspace](../packages/workspace/src/index.ts)、[tools](../packages/tools/src/index.ts)、[mcp](../packages/mcp/src/index.ts) | 工作区权限、工具注册与执行、外部协议接入 |
| [skills](../packages/skills/src/index.ts)、[extensions](../packages/extensions/src/index.ts) | 方法发现与加载、可信扩展的注册与生命周期 |
| [memory](../packages/memory/src/index.ts) | RSH Provenance 提取、治理、存储与检索 |
| [evaluations](../evaluations)、[tests](../tests) | 实验接线和独立评分、工程回归与反例 |

## 当前开发路线

维护公共入口的向后兼容性。从 CLI 或 SDK 的正常调用开始复现，使用工具回执、证据和任务终态定位异常。[开发与交接](development-process.md)

科研任务的改动用同名换版、旧回执、缺失来源和错误结束做回归。对 RSH Provenance，同时检查已过时的结论和仍有效的规则。实测中，一条记忆同时依赖评分规则和旧分数表，换表后整条记忆暂停使用。[执行与验收](architecture.md) · [记忆治理](memory.md) · [工程回归](testing/README.md)

涉及新模型或新任务的对照另行确认协议、预算与数据授权。当前公开结果来自 18 个任务的配对实测。[评测报告](evaluation/README.md)
