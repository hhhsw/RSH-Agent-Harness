# RSH · Research Agent Harness

RSH 是面向科研任务的 TypeScript Agent SDK。模型选择行动，宿主控制权限并记录工具回执，科研任务用带版本的证据核对交付。System B 管理可跨会话复用的记忆，材料变更时复核相关条目。

[快速开始](#快速开始) · [科研执行](docs/architecture.md) · [System B](docs/memory.md) · [配对实测](docs/evaluation/README.md) · [源码导读](docs/README.md)

[![RSH 系统结构与 T16-D1 的证据修订过程](docs/assets/rsh-system.svg)](docs/assets/rsh-system.svg)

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

## 一次真实的证据修订

在正式配对实测的 T16-D1 中，预审按 `policy.json` 只计入有裁定标签的 8 条样本，alpha 为 6/8，beta 为 4/8。宿主换入修订后的 `scores.csv`，其中两条标签变化，当前结果变成 alpha 4/8、beta 6/8。依赖旧表的比较和推荐要重核。记忆中有一条仍适用的资格规则同时绑定了分数表，也被暂停投影。模型回读现行政策并修订建议，随后由独立进程核对并签发 beta，保留撤回 alpha 的记录。[执行与验收](docs/architecture.md) · [记忆重核细节](docs/memory.md)

## 配对实测

DeepSeek Flash 在 18 个已见任务上每题运行三对。简单 Loop 加直接记忆严格通过 **24/54**，RSH Harness 加默认 System B 通过 **48/54**，差 **+44.44 个百分点**，按题配对的 95% 区间为 **[25.93, 62.96]** 个百分点。差值衡量该模型在这批任务上的整套配置。单独机制的贡献及未见任务的表现仍待检验。[分组接线、判分、费用、失败与脱敏复算](docs/evaluation/README.md)

[工程回归](docs/testing/README.md) · [开发与交接](docs/development-process.md) · [MIT 许可证](LICENSE)
