# RSH · Research Agent Harness

RSH 是面向科研任务的 TypeScript Agent SDK。模型选择行动，宿主控制权限并记录工具回执，科研任务用带版本的证据核对交付。System B 管理可跨会话复用的记忆，材料变更时复核相关条目。

[快速开始](#快速开始) · [科研执行](docs/architecture.md) · [System B](docs/memory.md) · [配对实测](docs/evaluation/README.md) · [源码导读](docs/README.md)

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

## 更正两条标签后，为什么推荐变了

在一次实测中，Agent 比较了 alpha 和 beta 两个候选模型。8 条样本中，alpha 预测正确 6 条，beta 预测正确 4 条，因此先推荐 alpha。更正两条样本的标签后，Agent 按原规则重算，alpha 预测正确 4 条，beta 预测正确 6 条。Agent 撤回原推荐，改为推荐 beta，独立进程复核并确认了新推荐。[执行与验收](docs/architecture.md) · [记忆如何处理旧资料](docs/memory.md)

## 配对实测

用同一个 DeepSeek Flash 模型对比两套配置，在 18 项已见科研任务上各运行三次。基础循环直接保存和读取记忆，严格通过 **24/54 次**。RSH 检查交付并用 System B 复核记忆来源，严格通过 **48/54 次**。结果反映两套配置的整体表现。[评分标准、逐题结果与数据复算](docs/evaluation/README.md)

[工程回归](docs/testing/README.md) · [开发与交接](docs/development-process.md) · [MIT 许可证](LICENSE)
