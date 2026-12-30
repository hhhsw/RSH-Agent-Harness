# RSH · Research Agent Harness

RSH 是面向科研任务的 TypeScript Agent SDK。模型选择行动，宿主控制权限并记录工具回执，科研任务用带版本的证据核对交付。System B 管理可跨会话复用的记忆，材料变更时复核相关条目。

[快速开始](#快速开始) · [科研执行](docs/architecture.md) · [System B](docs/memory.md) · [评测结果](#评测结果) · [源码导读](docs/README.md)

[![RSH 系统结构，以及更正两条标签后如何更新推荐](docs/assets/rsh-system.svg)](docs/assets/rsh-system.svg)

## 快速开始

在 macOS 或 Linux 上使用 Node.js 24.12.0 和 Corepack。仓库锁定 pnpm 10.30.3。以下示例使用内置报告和固定演示模型，无需 API 密钥。

```sh
git clone https://github.com/hhhsw/RSH-Agent-Harness.git
cd RSH-Agent-Harness
corepack pnpm install --frozen-lockfile
corepack pnpm build

study="$(mktemp -d)"
corepack pnpm rsh compare --data-dir "$study" --approve
corepack pnpm rsh status --data-dir "$study"
```

实验 B 在所列条件下比 A 高 5.2 个百分点。输出同时给出验收检查、报告行号和版本。想试材料更换后的复核，或想接入自己的报告和模型，从[开发指南](docs/development-process.md)继续。嵌入应用时可直接运行[最小 SDK 示例](examples/minimal-agent/src/index.ts)。

## 评测结果

两组均使用 DeepSeek Flash，每组对 18 项已见任务中的每一项运行 3 次。

Baseline Agent 采用基础循环与直接记忆，RSH Agent 采用科研执行框架与默认 System B 记忆治理。

| 指标 | Baseline Agent | RSH Agent | 变化 |
| --- | ---: | ---: | ---: |
| 严格任务通过率 | 24/54（44.44%） | **48/54（88.89%）** | **+44.44 个百分点** |
| 科研检查正确率 | 269/315（85.40%） | 298/315（94.60%） | +9.21 个百分点 |
| 工程检查正确率 | 88/132（66.67%） | 130/132（98.48%） | +31.82 个百分点 |
| 跨阶段任务严格通过率（5 题） | 6/15（40.00%） | 12/15（80.00%） | +40.00 个百分点 |
| 每次严格通过的估算费用 | $0.0607 | $0.0229 | −62.22% |

结果反映两套配置在本次任务中的整体表现。[评测详情](docs/evaluation/README.md)

[工程回归](docs/testing/README.md) · [开发与交接](docs/development-process.md) · [MIT 许可证](LICENSE)
