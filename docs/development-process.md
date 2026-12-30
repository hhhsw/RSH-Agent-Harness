# 开发与交接

[当前开发路线](README.md#当前开发路线) · [架构](architecture.md) · [测试入口](testing/README.md)

## 准备工作区

推荐 Node.js 24.12.0 和 Corepack，仓库锁定 pnpm 10.30.3。兼容版本以根目录 [package.json](../package.json) 为准。CLI、工作区依赖和评测脚本使用构建产物，修改 TypeScript 后先构建。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
node examples/minimal-agent/dist/index.js
corepack pnpm rsh --help
```

最小 SDK 示例使用内存会话、固定模型和一个 echo 工具，预期是两轮模型调用、一次工具调用、终态 `completed`。嵌入其他应用时，从 [AgentOptions](../packages/agent/src/config.ts) 配置 `workspace`、`allowedTools` 和 `interaction`。宿主可传入自己的 ModelPort。使用 `storage: 'local'` 时，重开固定 `sessionId` 并设置 `resumeOnly: true` 可发现错误会话 ID。用完会话调用 `dispose()`。

## 用内置数据练习复核

从仓库根目录执行，以下命令使用同一个临时数据目录。默认固定模型与真实的解析、验收、持久化工具配合执行。

```sh
study="$(mktemp -d)"
corepack pnpm rsh compare --data-dir "$study" --approve
corepack pnpm rsh trace --data-dir "$study"
corepack pnpm rsh retain --data-dir "$study" --approve
corepack pnpm rsh retrieve --data-dir "$study"
corepack pnpm rsh replace b --data-dir "$study" --demo-revision
corepack pnpm rsh recheck --data-dir "$study" --approve
corepack pnpm rsh retrieve --data-dir "$study"
```

初次比较后可在 `trace` 看到审批和工具回执，`retain` 返回提交回执，`retrieve` 显示项目记忆。更换 B 后两份报告的划分方式不同，复核确认无法排名，旧比较不再进入记忆投影。科研命令默认使用新会话，`status` 和 `trace` 默认查看最近创建的会话。可用 `--session ID` 指定会话。

## 使用自己的报告

CLI 从 UTF-8 Markdown 表格读取准确率。将两份报告分别整理为 `a.md` 和 `b.md`，每份不超过 48 KiB，各保留一行 `Accuracy`，并按原文填写数据集、版本、划分和设置。引用指向导入的摘录，可在表格上方注明论文、页码和表号。

```markdown
| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |
| --- | --- | --- | --- | --- | --- | --- |
| Accuracy | 92.4 | % | Dataset-X | 2 | test | single run |
```

```sh
study="$(mktemp -d)"
corepack pnpm rsh replace a --from ./a.md --data-dir "$study"
corepack pnpm rsh replace b --from ./b.md --data-dir "$study"
corepack pnpm rsh compare --data-dir "$study" --approve
corepack pnpm rsh status --data-dir "$study"
```

用 `report a` 或 `report b` 查看正文与摘要，替换前可通过 `--expect SHA256` 检查旧版。退出码 `0` 表示操作完成，包含已确认不可比。退出码 `1` 为宿主错误，`2` 为参数无效，`3` 为批准被拒，`4` 为未达到验收条件。`--approve` 每次命令最多放行一次请求。

使用支持工具调用的 OpenAI Chat Completions 兼容模型时，在进程环境设置 [.env.example](../.env.example) 中的变量，按服务商地址填写 `AH_LLM_BASE_URL`，省去末尾的 `/chat/completions`。CLI 通过 `--model` 显式启用该配置，从进程环境读取变量。启用前确认材料允许发送到服务商。

## 技术调研与复用

开发前先核对现有接口、实现和测试。引入外部组件时记录来源、版本、许可、数据出入、复用选择、备选取舍及实际验证范围。当前接口优先沿用仓库自己的 [MIT](../LICENSE) SDK 和科研模块。

| 用途 | 当前选择和边界 |
|---|---|
| 本地存储 | 验证环境中 Node.js 24.12.0 内置 SQLite 3.50.4。SQLite 为公有领域实现，RSH Provenance 以 FTS5 和本地文件完成检索与对账。[Node SQLite](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html) · [SQLite 许可](https://sqlite.org/copyright.html) |
| 局部证据 | JSON Pointer 与受支持的 CSV 子集，使用可信配置限定片段，完整语义依赖通过宿主校验。[RFC 6901](https://www.rfc-editor.org/rfc/rfc6901.html) · [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180.html) |
| 实验程序与模型 | 实验程序使用 [固定 Node 镜像](../evaluations/e2e/sandbox.mjs)在本机 Docker 内隔离执行。配对试验使用 DeepSeek Flash，通过对话接口调用。[Docker 容器运行](https://docs.docker.com/reference/cli/docker/container/run/) · [DeepSeek 接口](https://api-docs.deepseek.com/api/create-chat-completion/) |

## 验证与交接

开始前确认本轮授权，查看 Git 分支、头提交、暂存区、工作树和未跟踪文件，保留已有改动。待审方案需经授权后进入实施。开发、定向测试及独立只读审核分别保留证据，修订后复审。交接记录包括运行环境、改动范围、回归命令、结果、未验证边界及阻塞。

先运行[对应定向回归](testing/README.md)，再运行 `corepack pnpm check`。评测变更前后保留原始判定和逐项差异。发布时排除凭据、私有会话、个人路径和原始模型轨迹。公开实测结果可通过 `node evaluations/paired-ld/recompute.mjs` 复算。需要新推理时另行确认授权与预算。
