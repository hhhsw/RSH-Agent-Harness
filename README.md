# RSH · Research Agent Harness

RSH 是面向科研任务的 TypeScript Agent SDK，支持带证据的任务交付和可追溯的跨会话记忆。

[快速开始](#05-quick-start) · [评测结果](#04-rsh-benchmark) · [技术文档](#06-documentation)

## 01 Architecture

[![RSH 架构与各层的职责](docs/assets/rsh-system.svg)](docs/assets/rsh-system.svg)

CLI 基于 SDK 的 Agent 运行时构建。模型选择行动，宿主设定工具权限和执行预算。RSH Harness 核对本次任务的交付，RSH Provenance 管理跨会话复用的记忆。[模块地图](docs/README.md#模块地图) · [SDK 入口](packages/agent/src/index.ts)

## 02 RSH Harness

[![RSH Harness 的行动、证据、交付验收与反馈闭环](docs/assets/rsh-harness.svg)](docs/assets/rsh-harness.svg)

工具回执把获准行动关联到实际输入和证据版本。运行时按交付契约核查结论、引用与产物的依赖，在预算内把缺项反馈给 Agent，促使其补读、执行或修订。[执行与验收](docs/architecture.md) · [契约检查](packages/agent/src/tasks/research-contract.ts)

## 03 RSH Provenance

**Evidence-Grounded Memory Governance**

[![RSH Provenance 的授权提取、裁决、依赖演化与安全召回](docs/assets/rsh-memory.svg)](docs/assets/rsh-memory.svg)

宿主授权独立提取。带出处的候选经裁决后标记为提交、重复、待审或拒绝。材料换版后按依赖复核条目，召回时按作用域、条目状态和来源过滤。[记忆治理](docs/memory.md) · [治理源码](packages/memory/src/system-b/governance.ts)

<a name="评测结果"></a>

## 04 RSH Benchmark

两组均使用 DeepSeek Flash，每组对 18 项已见任务中的每一项运行 3 次。

Baseline Agent 采用基础循环与直接记忆，RSH Agent 采用科研执行框架与默认 RSH Provenance 记忆治理。

| 指标 | Baseline Agent | RSH Agent | 变化 |
| --- | ---: | ---: | ---: |
| 严格任务通过率 | 24/54（44.44%） | **48/54（88.89%）** | **+44.44 个百分点** |
| 科研检查正确率 | 269/315（85.40%） | 298/315（94.60%） | +9.21 个百分点 |
| 工程检查正确率 | 88/132（66.67%） | 130/132（98.48%） | +31.82 个百分点 |
| 跨阶段任务严格通过率（5 题） | 6/15（40.00%） | 12/15（80.00%） | +40.00 个百分点 |
| 每次严格通过的估算费用 | $0.0607 | $0.0229 | −62.22% |

结果反映两套配置在本次任务中的整体表现。[评测方法与复算](docs/evaluation/README.md)

<a name="快速开始"></a>

## 05 Quick Start

推荐 Node.js 24.12.0 和 Corepack，仓库锁定 pnpm 10.30.3。示例使用内置报告和固定模型，无需 API 密钥。

```sh
git clone https://github.com/hhhsw/RSH-Agent-Harness.git
cd RSH-Agent-Harness
corepack pnpm install --frozen-lockfile
corepack pnpm build

study="$(mktemp -d)"
corepack pnpm rsh compare --data-dir "$study" --approve
corepack pnpm rsh status --data-dir "$study"
```

输出包含交付验收结果、引用行号和报告版本。[使用自己的报告](docs/development-process.md#使用自己的报告) · [最小 SDK 示例](examples/minimal-agent/src/index.ts)

## 06 Documentation

- [源码导读与开发路线](docs/README.md)
- [开发与交接](docs/development-process.md)
- [工程回归](docs/testing/README.md)
- [MIT 许可证](LICENSE)
