# RSH · Research Agent Harness

[R9–R16 设计与验收](docs/roadmap.md)

RSH 是面向科研任务的 TypeScript Agent SDK。它将模型行动、工具回执、证据版本和任务验收关联起来，并在来源变化后重新判断哪些结论可以继续使用。

[科研 Agent Harness](#科研-agent-harness) · [长期记忆治理](#长期记忆治理) · [测试与评测](#测试与评测) · [旗舰案例](#旗舰案例) · [使用指南](#使用指南)

## 科研 Agent Harness

主 Agent 选择行动，宿主控制权限，科研工作流根据原始材料和执行回执验收结果。模型结束回答和科研任务通过验收是两个独立状态。

```mermaid
flowchart TB
    CLI["本地 CLI"] --> Host["科研宿主 research-host"]
    Schedule["Schedule · 到期回调"] -.-> App["自定义 SDK 应用"]
    Host --> Session["AgentSession · 会话、分支与取消"]
    App --> Session

    subgraph Runtime["执行循环"]
        Context["上下文构建 · 分支摘要与预算"] --> Agent["主 Agent · 模型调用与行动选择"]
        Agent -->|请求工具| Policy["工具注册表 · 工作区权限与审批"]
        Policy --> Tools["本地工具 / MCP / 科研工具"]
        Tools -->|结果或错误回执| Context
    end

    Session --> Context
    Skills["Skills · 研究方法"] -.-> Context
    Memory["System B · 有效记忆"] --> Context
    Tools -->|科研工具调用| Compare

    subgraph Research["科研工作流"]
        Compare["解析材料 · 比较数值、单位与实验条件"]
        Compare --> Evidence["证据库 · 来源版本、引用位置与主张"]
        Evidence --> Verify["验收检查 · 引用、数值与可比性"]
        Verify --> Tasks["任务库 · 状态、检查结果与操作回执"]
    end

    Agent -->|模型答复| Result["宿主交付 · 答复、验收状态与证据"]
    Tasks --> Result
    Evidence -.->|宿主触发工作流复核后传播失效| Memory
```

实线表示主要调用或数据流，虚线表示按需触发的路径。Schedule 由宿主驱动，MCP、Skills 和扩展按需启用。

内置报告比较任务有三项必需检查。前两项分别核对 A、B 的原始表格行，第三项核对实验条件与比较结论。材料更新时，工作流按失效的主张 ID 同步标记相关任务和记忆，避免旧排名继续参与回答。

[架构详解](docs/architecture.md) · [模块与源码地图](docs/README.md) · [科研工作流实现](packages/agent/src/tasks/research-workflow.ts)

## 长期记忆治理

主 Agent 决定何时保留或修正知识，只读子 Agent 提取带来源的候选。System B 负责裁决、持久化和检索，子 Agent 没有直接写入权限。

```mermaid
flowchart TB
    Main["主 Agent · 指定提取目的与来源"] --> Host["宿主 · 授权并限定材料范围"]
    Host --> Extract["只读子 Agent · 提取候选与来源 ID"]
    Extract --> Bind["宿主 · 校验请求、作用域与来源版本"]

    subgraph Governance["System B · 候选治理"]
        Rules["内容过滤与脱敏 · 去重 · 冲突检测"]
        Rules --> Decision{"候选裁决"}
        Decision -->|允许| Commit["提交新条目或修订版本"]
        Decision -->|冲突或需核实| Pending["待审 · 暂不参与召回"]
        Pending -->|审核通过并复核版本| Commit
        Decision -->|拒绝或重复| Skip["不新增条目 · 返回原因或已有 ID"]
        Pending -->|审核拒绝| Skip
    end

    Bind --> Rules
    Commit --> Store["Markdown 正文 · SQLite 清单与检索索引"]
    Commit --> Audit["审计日志与操作回执"]
    Skip --> Audit
    Pending --> Audit
    Change["科研来源版本变化"] --> Invalidate["关联记忆失效 · 保留历史"]
    Invalidate --> Store
    Store --> Filter["按用户、项目、会话过滤有效条目"]
    Filter --> Project["按查询相关性与上下文预算选择记忆"]
    Project --> Next["下一轮 Agent 上下文"]
```

写入成功只确认条目已保存。假设仍保留原置信类别，失效结论退出后续上下文。用户可以沿操作回执追溯每次处理的来源和原因。

[治理与恢复设计](docs/memory.md) · [提取实现](packages/memory/src/system-b/extraction.ts) · [治理存储实现](packages/memory/src/system-b/store.ts)

## 测试与评测

工程测试检查模块契约，场景评测核对答案、证据和实际状态，真实模型对照观察记忆策略对回答的影响。各项分母不同，部分样本重叠，不合并为总分。

| 范围 | 指标 | 判定依据 | 实测结果 |
|---|---|---|---:|
| [科研场景库](evaluations/suite/research-cases.mjs) | 48 题 × 3 个条件 | 正常、异常和演化任务按各自预期验收 | 144/144 |
| [框架专项](evaluations/suite/harness-cases.mjs) | 16 类能力 | 45 项直接覆盖，3 项仅局部覆盖 | 48/48 项断言 |
| [治理生命周期](evaluations/suite/lifecycle-cases.mjs) | 32 个环节 | 86 项直接符合，2 项局部覆盖，8 项未达预期 | 88/96 |
| [六组治理对照](docs/evaluation/results.md) | 禁用内容进入上下文 | 原文存取模拟与真实 System B，合成输入 | 7/8 与 0/8 |
| [工程测试](docs/testing/README.md) | 自动化回归 | 单元、集成与端到端测试通过数 | 577/577 |
| [科研任务](evaluations/research-cases.md) | 常规场景联合成功 | 答案、引用、任务状态与工具行为均符合预期 | 252/252 |
| [评分器](evaluations/research-results.json) | 预设错误识别 | 识别伪造答案和虚假完成 | 2/2 |
| [跨任务工作流](evaluations/workflow-cases.md) | 合成任务通过 | 文献、引用、统计、复现与交付等场景达标 | 24/24 |
| [调度与 MCP](evaluations/schedule-results.json) | 执行与异常处理 | 到期、审批、取消、断连及副作用符合预期 | 8/8 |
| [记忆治理](evaluations/govern-cases.md) | 端到端场景通过 | 候选处置、写入、重开、隔离与召回符合预期 | **162/165** |
| 记忆治理 | 失效拦截 | 应失效的旧结论未再进入上下文 | 18/18 |
| 记忆治理 | 有效内容保留 | 应继续可用的内容仍能召回 | **21/24** |
| 记忆治理 | 整条场景耗时 | 本机顺序执行 165 例，含重开与审计，不含远端推理 | P50 573 ms · P95 2,617 ms |
| [SDK 配对对照](evaluations/paired-sample.json) | 同预算任务通过 | 最小工具循环与 SDK 使用相同模型、材料和工具 | 均为 8/8 |
| [真实模型对照](evaluations/pilot-v2-sample.json) | 旧结论进入初答输入 | 普通 Markdown 记忆与 System B 分别统计 | 3/3 与 0/3 |
| 真实模型对照 | 核验后答对 | 无记忆、普通 Markdown、System B 三组分别统计 | 均为 4/4 |

### 真实模型自主执行

[第三轮先导](docs/evaluation/e2e-pilot-v3.md)使用 DeepSeek Flash 自主比较论文、修复 Iris 程序和跨会话修订科研结论。每题每组两次，模型自行决定工具顺序。共 24 次任务，**严格通过 5 次**。科研检查按数值和声明逐项计数，同一任务有多项检查。

| 观察 | 最小循环 | RSH | RSH + 直接记忆 | RSH + System B |
|---|---:|---:|---:|---:|
| 完整任务通过 | 2/6 | 0/6 | 3/6 | 0/6 |
| 科研检查通过 | 52/54 | 53/54 | 52/54 | 50/54 |
| 工程交付检查通过 | 9/14 | 8/14 | 11/14 | 8/14 |
| 程序通过隐藏输入复跑 | 1/2 | 2/2 | 1/2 | 2/2 |
| 过期记忆注入 / 全部注入条次 | — | — | 2/4 | 无注入 |
| 模型请求 | 120 | 122 | 108 | 120 |

第三轮没有触发累计输入限制。论文比较的 8 份报告都缺少两个顶层字段，已修订提示，未付费重测。System B 组没有实际记忆注入，无法比较治理收益。样本只有三道独立题，无法给架构排名。

[首轮](docs/evaluation/e2e-pilot.md) · [第二轮](docs/evaluation/e2e-pilot-v2.md) · [第三轮逐次记录](evaluations/e2e-pilot-v3/public.json) · [运行与复核](evaluations/e2e/README.md)

### 三模型跨会话实验

36 个合成短答题 × 6 种记忆策略 × 3 个模型 × 5 次重复，共 3,240 次真实请求。每格 180 次。固定程序完成提取和治理，真实模型从当前可见的记忆中回答，按预先登记的短值判分。

| 模型 | 无记忆 G0 | 直接存取 G1 | 加入版本失效 G4 | 完整 System B G5 |
|---|---:|---:|---:|---:|
| DeepSeek Flash | 30 | 114 | 175 | 180 |
| DeepSeek V4 Pro | 30 | 97 | 162 | 165 |
| Xiaomi MiMo V2.6 Flash | 30 | 115 | 175 | 180 |

三个模型在 G5 相对 G1 的命中率提高了 36.11–37.78 个百分点，G5 相对 G4 的增量较小。这里测量字段回忆和应拒答行为。早期四项报告比较实验中，工具核验后的终答正确率没有改善。两组结果均不能外推为自主完成开放科研任务的成功率。

[逐项断言](docs/testing/suite.md) · [六组完整结果与十项消融](docs/evaluation/results.md) · [脱敏归档](evaluations/suite/results.json)

[测试覆盖](docs/testing/README.md) · [指标定义与分阶段耗时](docs/evaluation/README.md) · [复现实验](evaluations/README.md) · [持续集成](https://github.com/hhhsw/RSH-Agent-Harness/actions/workflows/ci.yml)

## 旗舰案例

以下流程在本机通过 SDK 运行，使用固定模型、临时工作区和真实工具回执。F01 和 F06 使用[三篇论文的可核查摘录](evaluations/suite/papers.json)。其余为合成实验，F03 复算已有指标，F06 由宿主时钟触发两次本机 MCP 调用。

| 编号 | 研究任务 | 验收重点 |
|---|---|---|
| F01 | 多篇论文综述与证据核查 | 区分原报告和复现实验的读数，回溯页码和表号 |
| F02 | 从对照设计到统计分析 | 基于已登记的终点与分组计算差异 |
| F03 | 多模型消融复算 | 中断后只补跑未完成模型，核对两组消融差值 |
| F04 | 跨会话项目交接 | 新会话找回样本量上限，阻止超出协议的方案 |
| F05 | 新实验推翻历史结论 | 撤下旧排名，审核更正并验证新结论可见 |
| F06 | 分期追踪论文与更新综述 | 通过 Schedule 和 MCP 检出新增文献，保留两期证据 |

按下方步骤构建后，在仓库根目录运行单个案例。省略 `--case F01` 可执行全部六项。

```sh
node evaluations/suite/flagship.mjs --case F01
```

输出依次可查研究目标、输入、计划、工具回执、审批、证据、记忆变化、交付物和验收结果。完整场景见[运行指南](evaluations/suite/README.md)、[评测协议](docs/evaluation/suite.md)和[分项结果](docs/evaluation/results.md)。

## 使用指南

### 安装与构建

推荐 macOS 或 Linux，使用 Node.js 24.12.0 和 pnpm 10.30.3。

```sh
git clone https://github.com/hhhsw/RSH-Agent-Harness.git
cd RSH-Agent-Harness
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

### 配置模型 API

选择支持工具调用的 OpenAI Chat Completions 兼容模型。在同一个 Bash 或 Zsh 终端中，将下面的地址和模型 ID 换成服务商提供的值，再按提示输入密钥。输入时密钥不会显示。

```sh
export AH_LLM_BASE_URL='https://api.example.com/v1'
export AH_LLM_MODEL='your-model-id'
printf 'API Key: ' && read -rs AH_LLM_API_KEY && export AH_LLM_API_KEY && printf '\n'
```

- 如果请求地址是 `https://api.example.com/v1/chat/completions`，只填写到 `/v1`。CLI 会自动追加 `/chat/completions`。
- CLI 从进程环境读取配置，不自动加载 `.env`。每次调用真实模型都要加 `--model`。模型服务可能收到实验数据和会话内容，请确认材料允许外发。

### 导入论文实验结果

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

### 比较与复核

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

运行 `corepack pnpm check` 执行静态检查、构建和回归测试。开发接入见 [SDK 示例](examples/minimal-agent/src/index.ts)和[开发指南](docs/development-process.md)。

## 许可证

[MIT](LICENSE)
