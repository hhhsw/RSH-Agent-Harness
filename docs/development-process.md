# 开发与调试

[源码导读](README.md) · [系统架构](architecture.md) · [测试清单](testing/README.md)

## 准备工作区

推荐 Node.js 24.12.0 和 pnpm 10.30.3。先从仓库根目录执行下列命令。TypeScript 包使用项目引用，CLI 和评测工具读取构建后的模块。修改源码后先重新构建。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
node examples/minimal-agent/dist/index.js
corepack pnpm rsh --help
```

最小示例用内存会话和脚本模型调用一次 echo 工具。检查终态与会话节点后，再尝试[科研演示](../README.md)。Node 的 SQLite 实验性提示不代表执行失败。若 Corepack 不可用，安装与根目录 `packageManager` 对应的 pnpm 并确认 Corepack 命令可用。

## 选择接入层

- **构建自己的宿主**。从 [AgentOptions](../packages/agent/src/config.ts) 了解 `workspace`、模型、`allowedTools` 和 `interaction`。先给最少工具权限。传入带 `complete` 方法的 ModelPort 可在无凭据条件下调试。会话用完后在 finally 中执行 `dispose()`。
- **保留和恢复会话**。为 `storage: 'local'` 设置稳定的 sessionId 与独立的 storageDirectory。设置 `resumeOnly: true` 可防止用错误 ID 静默创建新会话。System B 另有作用域和存储目录，不能把会话记录当作已审核记忆。
- **增加科研能力**。把输入校验和精确解析放入[科研模块](../packages/agent/src/research)，把跨回合验收放入[任务模块](../packages/agent/src/tasks)。在宿主注册工具和审批。新增命令只做参数解析、调用和展示。增加指标时明确单位、方向、可比条件、缺失处理和引用位置。
- **接入 MCP 或定时操作**。先读[调度单测](../tests/agent/schedule.test.mjs)和[MCP 对照](../tests/mcp/schedule-mcp.test.mjs)。宿主提供时钟和执行回调，明确取消时哪些工作已提交。模型或外部材料不能代替用户授权。

## 用自己的报告验证

先按首页创建 `study`。读取样例并准备两个 UTF-8 文件。CLI 识别固定列名，支持的表格语法是 Markdown 的子集。每份报告只提供一条目标指标，保留明确的单位和实验条件。

```markdown
| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |
| --- | --- | --- | --- | --- | --- | --- |
| Accuracy | 80.1 | % | RSH-1 | 1 | holdout | single trial |
```

```sh
corepack pnpm rsh report a --data-dir "$study"
corepack pnpm rsh replace a --from ./a.md --data-dir "$study"
corepack pnpm rsh replace b --from ./b.md --data-dir "$study"
corepack pnpm rsh recheck --data-dir "$study" --approve
```

`report` 返回当前材料和摘要。向 `replace` 传入 `--expect SHA256` 可检查旧版本。默认 CLI 命令使用固定演示模型，比较由工具实际完成。启用在线模式时只在受信任进程中设置 [.env.example](../.env.example) 所列变量。CLI 从进程环境读取配置，不自动导入项目根目录的 .env。

| 退出码 | 含义 | 排查方式 |
|---|---|---|
| 0 | 操作达到预期，包括已确认不可比 | 看检查原因和来源 |
| 1 | 宿主错误或材料版本冲突 | 核对目录、数据租约、文件和摘要 |
| 2 | 参数无效 | 运行 `rsh --help` |
| 3 | 授权被拒绝 | 核对操作及材料，确认允许后再批准 |
| 4 | 验收未通过或结果不完整 | 查看 `status` 和 `trace`，补齐缺失条件 |

## 修改与提交

1. 从对应模块的最小回归开始，记录输入、预期、观察和失败原因。测试使用合成材料和临时目录。
2. 修改接口时检查依赖方向。运行 `corepack pnpm lint` 检查源码和包边界，执行 `corepack pnpm build`。例如修改表格解析后运行 `node --test tests/unit/research-reader.test.mjs`。
3. 执行 `corepack pnpm check` 做完整回归。HTTP 和本地 MCP 测试需要回环网络或子进程。命令测试依赖平台进程组，推荐 Linux 或 macOS。
4. 如果源码摘要变化导致历史对账失败，重跑对应实验并核对逐条差异。不要为消除失败直接手改评分或原始结果。治理 165 条矩阵另按[实验说明](testing/README.md)运行。
5. 提交变更时给出验证环境与未测范围。保留最小反例，排除 .env、私有会话、数据库、模型原文与个人路径。

## 技术调研与复用

使用外部组件前核对维护来源、版本、许可、数据边界和验证方式。优先复用仓库里的公开接口。评测采用单独的预期与证据规则，不能让模型直接看到答案。新增依赖时更新锁文件。有关数据存储、故障恢复和迁移，见[长期记忆设计](memory.md)。

## 扩展评测验收

场景库版本在 Node.js 24.12.0 上完成构建、12 个工作区包边界检查和 520 项自动化回归。评测目录另跑 `corepack pnpm exec eslint evaluations/suite`。科研评分器经过重复结束事件、缺失审批、错误产物路径和无效审批字段的反例复核。新增测试和评分器的入口见[场景库与实验协议](evaluation/suite.md)。

修改评测时先运行对应的 `tests/agent/suite-*.test.mjs`，再在独立目录复跑需要更新的组。更改评分前后保留原记录并逐项解释差异。生成归档后运行 `node evaluations/suite/report.mjs --verify evaluations/suite/results.json`，检查[分组结果](evaluation/results.md)是否一致。线上请求只在模型与预算已确定时执行，日常回归不产生外部推理费用。

## 自主科研任务对照

[实验设计](evaluation/e2e.md)与[实测记录](evaluation/e2e-pilot.md)分开维护。任务评分、实验工具和执行统计分别开发，经独立审核后运行冻结版本 `cb58948`。第一阶段已执行 24/24、通过 0/24，账本按最高费率和缺失预留计入 6.7598931 美元。原始轨迹和盲评包留在运行机。正式、跨模型和消融未启动。

修订协议保留历史评分，单独更新公开任务结构、预算、错误计量、实际故障计数和投影统计。运行前检查 `--plan`、任务摘要及构建版本。旧协议目录不能用新协议续跑。下一步应先在独立预算下复验三道先导题，并区分未交付、字段不符与数值错误。未完成受控进程中断及相同工具下的计划对照前，不启用对应消融。

复用本仓库 MIT 许可下的 SDK 与 System B。脚本运行使用 [Docker Engine 容器隔离](https://docs.docker.com/engine/containers/run/) 和单独的 [Node.js 24.12.0 镜像](https://github.com/nodejs/docker-node)，本仓库不分发镜像。模型通过 [DeepSeek 对话接口](https://api-docs.deepseek.com/api/create-chat-completion/) 接入，无额外推理 SDK。材料许可及峰值计费口径见实验设计。

修订版验收已完成。执行 `RSH_E2E_DOCKER_TEST=1 corepack pnpm check`，548 项通过、无失败或跳过，其中 28 项覆盖自主任务评测。另对评测目录和复评脚本运行 ESLint。独立审核复算了 24 项原始判定、检查与指标，核对公开结果与 135 个文档链接。新版只做离线和容器验证，未重发推理。

### 第二次先导

本轮单独授权 10 美元，限 `f9567c5` 的 DeepSeek Flash 先导。固定 T01、T08、T16 各四组两次，按三道独立题做配对。保留第一轮原目录，使用独立工作区、独立账本与相同的四组工具。执行与复审分开。观察指标包括完整任务通过数、无效工具参数、轮次耗尽、隐藏输入复跑、过期来源暴露及终审撤回。两轮同时改变了输出预算、请求额度和字段约定，不能将两轮差异归因于某一项改动。

第二轮已完成 24 项，整题通过 4 项。独立复评逐项重算后，判定、检查项和指标全数相符。原目录 235 个文件的整体摘要与实验前一致。独立工作区启用 Docker 的全量回归为 548/548。527 次请求均有计量，按峰值费率估算 0.8877675 美元。新原始记录保留在 `.data/e2e/v2-workspace/.data/e2e/pilot/`，可分享的统计见[第二轮报告](evaluation/e2e-pilot-v2.md)。正式与跨模型实验保持未启动。

## R9–R16 交接

已授权按[设计与验收](roadmap.md)更新文档并先发布截至第二轮先导的成果，再启动开发。R9–R12 负责公开契约与执行路径，R13–R14 负责 System B，R15 负责独立评测，R16 负责离线复核及后续真实实验。由主线维护进度，开发、测试与只读复审分派给独立子 Agent。原两轮预算均已完成指定试次。

公开基线 `64402cc` 含两次先导和 R9–R16 设计，已核对公开 main，[远程 CI](https://github.com/hhhsw/RSH-Agent-Harness/actions/runs/52448896418)通过。后续开发在此基础上分别维护三个边界。

| 范围 | 复用入口 | 送审要求 |
|---|---|---|
| R9、R11、R12 | SDK 的任务、验收与工具事件 | 过期回执、误报完成、循环和重写反例；模型只看到公开条件 |
| R10、R15 | 计量、隔离复跑、参考计算 | 旧轨迹复核、逐请求费用保护、科研结果和严格验收分别给出分母 |
| R13、R14 | System B 提取、事务及审计 | 片段与文件依赖、跨作用域、失效传播、重开和反馈 |
| R16 | 独立工作区、协议摘要、冻结归档 | 限额、授权、匿名化及工作区隔离检查，分开报告离线和真实模型结果 |

R16 新授权限第三轮 DeepSeek Flash 先导 24 次，共 10 美元。仅使用公开或合成输入。开发与独立预检通过后，在独立目录运行。正式、跨模型和消融不使用这笔预算。

### 实现复用和边界

- R9/R11/R12 复用本仓库 MIT 的 `@ah/agent` 0.2.0、`@ah/core` 0.1.0 与工具提交事件，使用 [Node.js 24.12.0 crypto](https://nodejs.org/download/release/v24.12.0/docs/api/crypto.html) 计算内容摘要。宿主公开验收只证明交付满足可见要求。
- R13/R14 复用 MIT `@ah/memory` 0.1.0 的受限提取和事务日志。采用 [Node SQLite](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html) 与 [SQLite 公有领域实现](https://sqlite.org/copyright.html)。结构定位参考 [RFC 6901](https://www.rfc-editor.org/rfc/rfc6901.html) 和 [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180.html)，只支持可明确定位的子集。
- R10/R15 复用原本的费用账本、参考计算和 [Docker 运行隔离](https://docs.docker.com/reference/cli/docker/container/run/)。执行环境为 Node 24.12.0 和 Docker Engine 29.10.2。输入系数由第二轮记录校准，无新增分词器，不能据此保证跨模型精度。

### 第三轮交接

R9–R15 的首批实现与独立审核已完成。R12 的旧辅助文件、阶段回执和报告自引反例已修复。R14 已验证同级限定条件变化、截断提取和反馈准入。R15 分开评价科研结果、工程交付与严格终态，复评按请求核对费用。历史 `probes.json` 通过原离线程序重新生成，只有存储模块源码摘要变化。

R16 以 `1695126` 完成第三轮 24 次，严格通过 5 次。470 次请求按峰值估算 0.6327747 美元，已完整对账。独立复评 24 条轨迹无差异。冻结工作区的容器回归 573/573。原始文件保存在本地 `.data/e2e/v3-workspace/.data/e2e/v3/pilot/`，公开观察及局限见[第三轮报告](evaluation/e2e-pilot-v3.md)。

交付提示已另升至版本 2，覆盖 31 阶段 × 4 组的离线消息结构检查。此版本未重新采集真实模型数据。D 的三批候选未通过批次校验，唯一有提交的批次已在最后阶段，无法比较投影效果。正式、跨模型、第三方框架和付费消融保持未启动。下一步先用合成材料独立测量提取批次的拒绝原因和下游投影机会，保持来源校验及权限边界。

第三轮后，交付与记忆提取提示均经独立复审。提取提示明确了条件数组与片段逐字引用规则，未放宽整批校验。最终版本使用 `RSH_E2E_DOCKER_TEST=1 corepack pnpm check` 回归，577/577 通过，零跳过，覆盖真实 Docker 执行。两处调整均未新增模型请求，第三轮成绩仍对应冻结提交。
