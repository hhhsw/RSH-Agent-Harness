# 工程回归

[开发指南](../development-process.md) · [科研执行](../architecture.md) · [记忆治理](../memory.md) · [独立配对实测](../evaluation/README.md)

在仓库根目录运行。默认套件使用脚本模型、回环服务和临时工作区，无需真实模型凭据。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm check
```

`check` 执行 ESLint、包依赖边界检查、TypeScript 构建和 Node 测试。[CI 配置](../../.github/workflows/ci.yml)使用 Node.js 24.12.0 执行同一入口。

## 从故障定位到测试

| 被测边界 | 可执行入口 | 典型反例 |
|---|---|---|
| 执行循环与会话 | [Core](../../tests/core/agent-loop.test.mjs) · [持久化](../../tests/agent/persistent-agent.test.mjs) | 工具调用失配、取消与恢复 |
| 工作区和交互 | [权限](../../tests/agent/permission-modes.test.mjs) · [MCP](../../tests/agent/mcp.test.mjs) | 拒绝、取消、断连 |
| 本地科研演示 | [CLI](../../tests/cli/research-cli.test.mjs) · [读取器](../../tests/unit/research-reader.test.mjs) | 版本冲突、不可比报告、范围约束 |
| 证据与交付 | [证据](../../tests/agent/research-evidence.test.mjs) · [科研契约](../../tests/agent/research-contract.test.mjs) · [跨进程续审](../../tests/agent/e2e-research-continuity.test.mjs) | 同名换版、旧执行回执、提前结束 |
| RSH Provenance | [会话提取](../../tests/agent/system-b.test.mjs) · [演化](../../tests/local-memory/system-b-evolution.test.mjs) · [片段重核](../../tests/local-memory/system-b-recheck-fragment.test.mjs) | 授权过程中换源、失效、恢复与范围隔离 |
| 容器与评分 | [实验沙箱](../../tests/agent/e2e-lab.test.mjs) · [评分任务](../../tests/agent/e2e-tasks.test.mjs) | 程序未执行、交付伪造、超时隔离 |

改动交付契约和换版逻辑时可定向执行以下测试。

```sh
corepack pnpm build
node --test tests/agent/research-contract.test.mjs tests/agent/e2e-research-continuity.test.mjs tests/agent/e2e-tasks.test.mjs
node --test tests/local-memory/system-b-evolution.test.mjs tests/local-memory/system-b-recheck-fragment.test.mjs
```

## 容器专项

本机 Docker 运行时须能访问 Unix 套接字。先安装沙箱使用的固定镜像，此命令可能访问镜像仓库。设置开关后，测试会实际启动容器检查程序执行和隔离。

```sh
docker pull node@sha256:929c026d5a4e4a59685b3c1dbc1a8c3eb090aa95373d3a4fd668daa2493c8331
RSH_E2E_DOCKER_TEST=1 corepack pnpm check
```

一般回归跳过需显式启用的 Docker 用例。容器专项仍使用测试材料和固定模型。脱敏数据和复算入口见[配对实测报告](../evaluation/README.md)。
