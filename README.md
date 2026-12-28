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

## 配置模型 API

选择支持工具调用的 OpenAI Chat Completions 兼容模型。在同一个 Bash 或 Zsh 终端中，将下面的地址和模型 ID 换成服务商提供的值，再按提示输入密钥。输入时密钥不会显示。

```sh
export AH_LLM_BASE_URL='https://api.example.com/v1'
export AH_LLM_MODEL='your-model-id'
printf 'API Key: ' && read -rs AH_LLM_API_KEY && export AH_LLM_API_KEY && printf '\n'
```

- 如果请求地址是 `https://api.example.com/v1/chat/completions`，只填写到 `/v1`。CLI 会自动追加 `/chat/completions`。
- CLI 从进程环境读取配置，不自动加载 `.env`。每次调用真实模型都要加 `--model`。模型服务可能收到实验数据和会话内容，请确认材料允许外发。

## 导入论文实验结果

当前 CLI 核对两组实验的准确率及可比条件，不直接解析 PDF。请将论文中的两组结果分别整理为 `a.md` 和 `b.md`，使用 UTF-8 编码，每份不超过 48 KiB。

每份文件保留一行 `Accuracy`。按原文填写数据集、版本、划分方式和实验设置，并在表格上方注明论文及表号，便于回查。以下为单份文件的格式示例。

```markdown
来源：论文标题，表 3，第 6 页

| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |
| --- | --- | --- | --- | --- | --- | --- |
| Accuracy | 92.4 | % | Dataset-X | 2 | test | single run |
```

将下方路径改为自己的文件位置。两次导入均成功后再运行比较。每个研究项目使用独立的数据目录。

```sh
study="$HOME/rsh/study-01"
corepack pnpm rsh replace a --from "$HOME/papers/a.md" --data-dir "$study"
corepack pnpm rsh replace b --from "$HOME/papers/b.md" --data-dir "$study"
```

## 比较与复核

```sh
corepack pnpm rsh compare --model --approve --data-dir "$study"
corepack pnpm rsh status --data-dir "$study"
```

`--approve` 仅授权本次操作。查看任务状态、检查结果、数值和引用行号。引用指向导入的 Markdown，需自行核对摘录与论文原文是否一致。实验条件不一致时，不能直接按准确率排名。

修订材料后，重新导入对应文件并复核。以更新 B 为例。

```sh
corepack pnpm rsh replace b --from "$HOME/papers/b.md" --data-dir "$study"
corepack pnpm rsh recheck --model --approve --data-dir "$study"
```

如需跨会话保留已核验的结论，可运行以下命令提交记忆候选并查看实际召回结果。

```sh
corepack pnpm rsh retain --model --approve --data-dir "$study"
corepack pnpm rsh retrieve --model --data-dir "$study"
```

无需 API 的本地验证可使用内置 Markdown 报告运行 `corepack pnpm rsh compare --data-dir "$(mktemp -d)" --approve`。

## 测试与评测

运行 `corepack pnpm check` 执行静态检查、构建和回归测试。科研任务与记忆治理的评测可按[复现指南](evaluations/README.md)单独运行。

## 文档

- [源码导读](docs/README.md) · [系统架构](docs/architecture.md) · [长期记忆治理](docs/memory.md)
- [SDK 示例](examples/minimal-agent/src/index.ts) · [开发指南](docs/development-process.md)
- [测试清单](docs/testing/README.md) · [评价方法与结果](docs/evaluation/README.md) · [持续集成](https://github.com/hhhsw/RSH-Agent-Harness/actions/workflows/ci.yml)

## 许可证

[MIT](LICENSE)
