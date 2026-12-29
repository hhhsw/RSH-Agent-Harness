# 怎样读 RSH

[R9–R16 设计与验收](roadmap.md)

建议先用[首页示例](../README.md)在本机比较两份报告。读源码时始终追问三个问题。一条结论对应哪份原始材料？哪次操作真正提交了结果？材料变化后，旧结论还能不能参与回答？

## 按目标选入口

| 想做什么 | 推荐顺序 |
|---|---|
| 了解产品和限制 | [快速开始](../README.md) → [架构](architecture.md) → [评价结果](evaluation/README.md) |
| 将 Agent 嵌入自己的程序 | [开发指南](development-process.md) → [公共接口](../packages/agent/src/index.ts) → [宿主装配](../packages/research-host/src/host.mjs) |
| 研究长期记忆 | [治理设计](memory.md) → [存储实现](../packages/memory/src/system-b/store.ts) → [治理用例与计时](../evaluations/govern-cases.md) |
| 对比自主执行能力 | [端到端实验](evaluation/e2e.md) → [任务与评分](../evaluations/e2e/) |
| 复核研究结论 | [评分方法](evaluation/README.md) → [场景矩阵](testing/README.md) → [实验命令](../evaluations/README.md) |

首页负责运行示例。这里解释模块之间如何配合。设计文档说明状态归属与失败行为。测试文档从需求定位到可执行的正反例。评测文档记录统计口径和适用范围，原始观测与评分代码放在一起，便于重新计算。

## 第一次读源码的五个停靠点

1. 在 [CLI](../apps/cli/src/main.mjs) 搜索 `--approve` 和 `--data-dir`，看参数怎样映射到一次操作。随后读 [openResearchHost](../packages/research-host/src/host.mjs) 的 `run`，观察宿主如何选会话并限制工具。
2. 跟进 [createAgent](../packages/agent/src/create-agent.ts)、[bootstrapAgent](../packages/agent/src/bootstrap.ts) 和 [LocalAgentSession](../packages/agent/src/agent-session.ts)。前两处负责组装，第三处接收 prompt、交互请求和事件。只想了解循环，可先读[不带数据库的示例](../examples/minimal-agent/src/index.ts)。
3. 从[宿主科研服务](../packages/research-host/src/research.mjs)进入 [ResearchTaskWorkflow](../packages/agent/src/tasks/research-workflow.ts)。读[比较函数](../packages/agent/src/research/comparison.ts)，再查看[证据库](../packages/agent/src/research/evidence-store.ts)和[任务库](../packages/agent/src/tasks/store.ts)。用一次缺失报告的情况追踪为什么只能交付部分结果。
4. 从[会话记忆接入](../packages/agent/src/system-b.ts)进入[受限提取](../packages/memory/src/system-b/extraction.ts)、[候选治理](../packages/memory/src/system-b/governance.ts)和[事务存储](../packages/memory/src/system-b/repository.ts)。对照 `retain`、`retrieve` 与 `correct` 的不同权限。
5. 回到[独立评分器](../evaluations/research-score.mjs)，看评分如何核对原始答案、工具事件、审批、持久回执和引用。尝试找出[造假反例](../tests/unit/research-score.test.mjs)为何不通过。

## 模块地图

| 源码包 | 主要职责 | 什么时候需要改 |
|---|---|---|
| [agent](../packages/agent/src) | 对外会话接口、输入队列、科研工作流、计划与调度 | 新增会话选项、验收条件或任务状态 |
| [core](../packages/core/src) | 领域模型、循环、上下文构建、工具执行和插件生命周期 | 调整回合边界、调用模型或分配上下文 |
| [ai](../packages/ai/src) | 模型注册、流式消息和 SSE 处理 | 增加模型配置或排查响应流 |
| [workspace](../packages/workspace/src) | 路径范围、信任与审批决策 | 改变读写边界或权限模式 |
| [tools](../packages/tools/src) | 文件、搜索、补丁、命令和网络工具 | 添加工具实现或处理失败回执 |
| [mcp](../packages/mcp/src) | 外部工具、资源和提示的协议接入 | 调整传输、校验、取消与重连 |
| [skills](../packages/skills/src) | 查找、固定和加载研究方法 | 增加[比较方法](../skills/research-comparison/SKILL.md)等可选说明 |
| [extensions](../packages/extensions/src) | 可信扩展的注册、钩子和卸载 | 新增宿主级扩展或清理资源 |
| [memory](../packages/memory/src) | System B、兼容存储、提取、审计与检索 | 变更候选策略、作用域、排序或持久化 |
| [research-host](../packages/research-host/src) | 装配本地示例、管理材料与调用授权 | 改变本地演示或把科研流程接入新宿主 |

根目录还包括 [tests](../tests) 的回归和故障夹具、[evaluations](../evaluations) 的实验运行器与脱敏记录、[scripts](../scripts) 的 CI 和包边界检查。部分测试使用编程任务来验证命令、扩展和工作区权限。它们不需要单独安装另一个应用。
