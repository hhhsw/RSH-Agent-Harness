# RSH · Research Agent Harness

RSH 是用于构建科研 Agent 的 TypeScript SDK，提供任务编排、工具调用、上下文管理和证据核验。长期记忆系统 System B 负责候选审核、版本追踪与失效处理。配套 CLI 用于本地运行和验证科研工作流。

## 安装与构建

推荐 macOS 或 Linux，使用 Node.js 24.12.0 和 pnpm 10.30.3。

```sh
git clone https://github.com/hhhsw/RSH-Agent-Harness.git
cd RSH-Agent-Harness
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

## 本地运行

以下命令使用内置 Markdown 实验报告和脚本模型，无需 API 密钥。请在同一终端依次执行。

```sh
study=$(mktemp -d)

# 比较报告，保存并检索研究结论
corepack pnpm rsh compare --data-dir "$study" --approve
corepack pnpm rsh retain --data-dir "$study" --approve
corepack pnpm rsh retrieve --data-dir "$study"

# 替换报告，重新核验证据并查看任务状态
corepack pnpm rsh replace b --demo-revision --data-dir "$study"
corepack pnpm rsh recheck --data-dir "$study" --approve
corepack pnpm rsh status --data-dir "$study"
```

首次比较应显示准确率相差 5.2 个百分点。替换报告后，因实验划分不同，复核结果应为不可直接比较。

运行 `corepack pnpm rsh --help` 查看全部命令。接入真实模型时，按[配置模板](.env.example)设置进程环境变量并使用 `--model`。所选材料可能发送至模型服务。

## 测试与评测

运行 `corepack pnpm check` 执行静态检查、构建和回归测试。科研任务与记忆治理的评测可按[复现指南](evaluations/README.md)单独运行。

## 文档

- [源码导读](docs/README.md) · [系统架构](docs/architecture.md) · [长期记忆治理](docs/memory.md)
- [SDK 示例](examples/minimal-agent/src/index.ts) · [开发指南](docs/development-process.md)
- [测试清单](docs/testing/README.md) · [评价方法与结果](docs/evaluation/README.md) · [持续集成](https://github.com/hhhsw/RSH-Agent-Harness/actions/workflows/ci.yml)

## 许可证

[MIT](LICENSE)
