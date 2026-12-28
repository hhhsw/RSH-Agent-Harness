# RSH · Research Agent Harness

[![CI](https://github.com/hhhsw/RSH-Agent-Harness/actions/workflows/ci.yml/badge.svg)](https://github.com/hhhsw/RSH-Agent-Harness/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-217346.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13%20%3C25-315a81)](package.json)

**一个用 TypeScript 编写的科研 Agent 运行框架。** RSH 将任务执行、证据核验和长期记忆治理放进同一条可追溯的工作流。你可以嵌入 SDK，也可以用本地 CLI 逐步检查一次科研结论的生成、保存和失效。

[源码导读](docs/README.md) · [系统架构](docs/architecture.md) · [记忆治理](docs/memory.md) · [开发指南](docs/development-process.md) · [测试清单](docs/testing/README.md) · [评测报告](docs/evaluation/README.md)

## 从一个会改变答案的问题开始

昨天，实验 A 的准确率是 80.1%，实验 B 是 85.3%。两份报告使用相同的数据集版本、划分和实验设置，因此可以说 B 高 **5.2 个百分点**。今天，B 的报告改为 86.0%，同时将留出集评测改为交叉验证。

现在还能说 B 更好吗？RSH 会检查原始表格、版本与实验条件，暂停使用旧排名，给出**两份结果不能直接排名**的结论。你可以查看哪条证据变了、哪些任务检查受影响，以及旧记忆为什么没有进入下一次请求。

| 组成 | 负责什么 | 从哪里看 |
|---|---|---|
| Agent SDK | 组装模型、工具和权限，驱动回合、事件、取消与恢复 | [SDK 导出](packages/agent/src/index.ts) |
| 科研工作流 | 比较材料，记录引用位置与版本，用检查结果验收任务 | [研究任务](packages/agent/src/tasks/research-workflow.ts) |
| System B | 管理长期记忆的候选、审批、修正、失效和检索 | [治理与存储](packages/memory/src/system-b) |
| 评测工具 | 依据原始轨迹、文件和持久化回执独立评分 | [复现实验](evaluations/README.md) |

## 快速开始

推荐 macOS 或 Linux、Node.js 24.12.0 和 pnpm 10.30.3。支持的 Node 范围为 `>=22.13 <25`。以下命令使用 Bash 或 Zsh，在同一个终端中依次运行。首次安装依赖需要联网。默认演示无需 API 密钥。

```sh
git clone https://github.com/hhhsw/RSH-Agent-Harness.git
cd RSH-Agent-Harness
corepack pnpm install --frozen-lockfile
corepack pnpm build

study=$(mktemp -d)
corepack pnpm rsh compare --data-dir "$study" --approve
```

默认主模型和提取子模型由脚本驱动。工具读取、权限判断、数值比较、SQLite 写入和记忆治理都在本机实际执行。Node 可能提示内置 SQLite 仍是实验性接口。

### 保存结论，再换一份材料

```sh
# 将候选送入治理流程，在新会话查看可用记忆
corepack pnpm rsh retain --data-dir "$study" --approve
corepack pnpm rsh retrieve --data-dir "$study"

# 将实验 B 替换为改用交叉验证的版本，重新核对
corepack pnpm rsh replace b --demo-revision --data-dir "$study"
corepack pnpm rsh recheck --data-dir "$study" --approve

# 查看检查、历史记录和工具轨迹
corepack pnpm rsh status --data-dir "$study"
corepack pnpm rsh trace --data-dir "$study"
```

| 想确认的问题 | 看哪一步 |
|---|---|
| 比较结果来自哪里？ | `compare` 的数值、引用与检查结果。原始材料见[报告 A](packages/research-host/src/reports/report-a.md)和[报告 B](packages/research-host/src/reports/report-b.md) |
| 模型提出的记忆真的保存了吗？ | `retain` 的治理回执和 `retrieve` 的实际召回内容 |
| 为什么停止沿用排名？ | [修订版 B](packages/research-host/src/reports/report-b-revised.md) 的 Split 列及 `recheck` 的条件检查 |
| 如何回到此前的会话？ | 用 `sessions` 找到 ID，给支持的命令传入 `--session ID` |

数据写入 `$study/rsh-cli-v1`，代码仓库里的示例原件保持不变。换一个空目录即可重新开始。`--approve` 仅授权本次比较或提取。替换材料会直接修改演示目录内的副本，可用 `--expect` 防止覆盖已变更版本。

```sh
corepack pnpm rsh --help
corepack pnpm --silent rsh status --data-dir "$study" --json
```

## 运行机制

```mermaid
flowchart TD
    U[CLI 或嵌入式宿主] --> A[AgentSession]
    A --> T[工具与权限检查]
    T --> E[来源版本、引文与实验条件]
    E --> V[任务检查和持久化回执]
    V --> R[交付结论或说明缺口]
    A -->|需要长期保留| X[只读提取子 Agent]
    X -->|候选与来源| M[System B 治理]
    M -->|获准且仍有效| C[下次请求的上下文]
    C --> A
    E -->|来源变更| M
```

- **执行与验收分开记录。** 模型结束回答后，宿主还会核对工具回执、证据和任务要求。材料缺失时，正确的行为可以是明确报告部分完成。
- **提取与写入分权。** 子 Agent 只提交候选。System B 处理来源绑定、去重、冲突、审核与审计。保留假设时仍保留其未核实状态。
- **按需使用工具。** 宿主可以接入 MCP、Skill、扩展和单次到期调度。Schedule 由宿主驱动，同一实例内避免重复触发。演示不需要外部 MCP 服务。

## 嵌入 SDK

仓库使用 pnpm workspace。构建后在仓库根目录运行下面的最小检查。示例仅创建内存会话，使用内联模型，不向外发送请求。

```sh
node --input-type=module <<'JS'
import { createAgent } from './packages/agent/dist/index.js'

const agent = await createAgent({
  workspace: process.cwd(),
  storage: 'memory',
  allowedTools: [],
  model: {
    async complete() {
      return { finishReason: 'stop', text: '本地会话已建立。' }
    }
  }
})
try {
  const turn = await agent.prompt('检查本地会话')
  console.log(turn.status)
} finally {
  await agent.dispose()
}
JS
```

预期状态为 `completed`。继续阅读[最小工具循环示例](examples/minimal-agent/src/index.ts)或[科研宿主实现](packages/research-host/src/host.mjs)。工作区包按源码构建使用，README 不假定它们已发布到 npm。

## 如何验证

```sh
# 格式与依赖边界检查、编译、自动化回归
corepack pnpm check

# 无需密钥，复核真实模型的脱敏记录
node --test tests/unit/workflow-pilot.test.mjs

# 重新执行本机记忆治理场景并保留自己的报告
out=$(mktemp -d)
node evaluations/govern.mjs --json "$out/govern-results.json" --cases "$out/govern-cases.md"
```

| 验证范围 | 公开样本中的结果 |
|---|---|
| [科研报告比较](evaluations/research-cases.md) | 252 个常规场景通过，另 2 个故意伪造的答案均被识别 |
| [横向科研任务](evaluations/workflow-cases.md) | 24/24，覆盖文献定位、引用、统计、代码复现和报告交付 |
| [到期调度与 MCP](docs/testing/README.md#到期复核用例) | 8/8，含拒绝、远端错误、断连和取消 |
| [记忆治理与计时](evaluations/govern-cases.md) | 162/165。三个作用域下，仅修改附录也会暂停使用原本有效的结论 |
| [真实模型三组对照](docs/evaluation/README.md#真实模型复测) | 四种任务各跑一次。普通记忆和 System B 均召回 4/4 条约束，旧结论进入初答的次数分别为 3/3 和 0/3 |

工程回归、固定模型场景和真实模型观察采用不同分母。三组真实模型终答均为 4/4，未观察到最终正确率优势。上述观察仅覆盖给定样本，不能据此推断跨模型或跨学科表现。

## 使用边界与安全

- CLI 专注于特定格式的 Markdown 实验表格。工作流按给定规则核对材料，科研方法是否合理仍需研究人员判断。
- 使用真实模型时，向进程提供 `AH_LLM_BASE_URL`、`AH_LLM_MODEL` 和 `AH_LLM_API_KEY`，再显式使用 `--model`。在线评测使用 `--live`，可能产生费用。详见[配置示例](.env.example)与[评测说明](evaluations/README.md)。
- 模型可能接收所选材料、历史与记忆。只使用获准处理的数据。不要提交密钥、私人报告、会话目录或未经脱敏的模型日志。
- 本地工具继承宿主权限。只允许可信命令和 MCP 服务，在隔离工作区中运行不熟悉的项目。进程内权限控制不能替代系统沙箱。

## 参与开发

请先读[模块地图与阅读顺序](docs/README.md)，再按[开发流程](docs/development-process.md)运行对应的回归。报告问题时请附运行环境、最小合成输入、预期和实际结果。

本项目使用 [MIT 许可证](LICENSE)。
