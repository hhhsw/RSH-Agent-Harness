# RSH · Research Agent Harness

RSH 是面向科研的 TypeScript Agent SDK，提供基于证据的执行与验收、长期记忆治理，以及可复算的配对评测。

[快速开始](#05-quick-start) · [评测结果](#04-rsh-benchmark) · [技术文档](#06-documentation)

## 01 Architecture

[![RSH 架构与各层的职责](docs/assets/rsh-system.svg)](docs/assets/rsh-system.svg)

CLI 基于 SDK 运行。模型选择行动，宿主管理工具权限和执行预算。RSH Harness 验收交付，RSH Provenance 管理跨会话记忆。[模块地图](docs/README.md#模块地图) · [SDK 入口](packages/agent/src/index.ts)

## 02 RSH Harness

[![RSH Harness 的行动、证据、交付验收与反馈闭环](docs/assets/rsh-harness.svg)](docs/assets/rsh-harness.svg)

工具回执记录获准行动的实际输入与证据版本。运行时按交付契约核对结论、引用和产物，并在预算内反馈缺项。[执行与验收](docs/architecture.md) · [契约检查](packages/agent/src/tasks/research-contract.ts)

## 03 RSH Provenance

[![RSH Provenance 的授权提取、裁决、依赖演化与安全召回](docs/assets/rsh-memory.svg)](docs/assets/rsh-memory.svg)

经宿主授权提取的记忆按出处审核入库。来源换版后复核依赖，证据失效或待复核的记忆不再参与召回。[记忆治理](docs/memory.md) · [治理源码](packages/memory/src/system-b/governance.ts)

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

推荐 Node.js 24.12.0 和 Corepack。仓库锁定 pnpm 10.30.3。

```sh
git clone https://github.com/hhhsw/RSH-Agent-Harness.git
cd RSH-Agent-Harness
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

离线示例使用内置报告，输出验收结果、引用行号和报告版本。

```sh
corepack pnpm rsh compare --data-dir "$(mktemp -d)" --approve
```

使用自有报告时，按 [Markdown 表格格式](docs/development-process.md#使用自己的报告)准备 `a.md` 和 `b.md`。选择支持工具调用的 OpenAI Chat Completions 兼容模型，基础地址省略末尾的 `/chat/completions`。运行前确认报告内容允许发送给模型服务商。

在 Bash 或 Zsh 中替换示例地址和模型 ID。执行 `read` 时输入 API 密钥并回车，终端不会回显密钥。

```sh
(
  set -e
  export AH_LLM_BASE_URL='https://api.example.com/v1'
  export AH_LLM_MODEL='your-model-id'
  read -rs AH_LLM_API_KEY </dev/tty
  if [ -z "$AH_LLM_API_KEY" ]; then
    printf '%s\n' '请输入 API 密钥。' >&2
    exit 1
  fi
  export AH_LLM_API_KEY
  study="$(mktemp -d)"
  corepack pnpm rsh replace a --from ./a.md --data-dir "$study"
  corepack pnpm rsh replace b --from ./b.md --data-dir "$study"
  corepack pnpm rsh compare --data-dir "$study" --model --approve
)
```

## 06 Documentation

| 主题 | 文档 |
| --- | --- |
| 使用 | [CLI 与自有报告](docs/development-process.md#使用自己的报告) · [最小 SDK 示例](examples/minimal-agent/src/index.ts) |
| 架构 | [执行与验收](docs/architecture.md) · [记忆治理](docs/memory.md) |
| 开发 | [源码导读与开发路线](docs/README.md) · [开发与交接](docs/development-process.md) |
| 测试 | [工程回归](docs/testing/README.md) · [评测与复算](docs/evaluation/README.md) |

[MIT 许可证](LICENSE)
