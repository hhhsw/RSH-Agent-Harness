# 框架与治理逐项对照

[运行指南](../../evaluations/suite/README.md) · [科研任务编号](../evaluation/suite.md) · [实测局限](../evaluation/results.md)

## Harness 能力

关联编号表示设计对应关系。点击断言可定位实际执行的测试。每条框架断言均通过，标注“局部”的项仅能证明对应的受限行为。

| 编号 | 能力及行为 | 关联 | 具体断言 | 验证范围 |
|---|---|---|---|---|
| H01A | Loop · 多工具 | R01A | [read 和 grep 均返回对应回执，第二轮同时获得两个调用结果后才完成。](../../tests/agent/suite-harness.test.mjs#L67) | 脚本模型和两个本地工具。 |
| H01B | Loop · 失败调整 | R09B | [主文件读取失败，备用文件调用由失败回执触发，之后报告备用数据。](../../tests/agent/suite-harness.test.mjs#L91) | 脚本模型的固定回退策略。 |
| H01C | Loop · 正确停止 | R10B | [核对轮数、调用、超时和上下文限额终态，以及相应的实际调用次数。](../../tests/core/agent-loop.test.mjs#L793) | 固定资源限额。 |
| H02A | Context · 长文压缩 | R03A | [模拟模型报告溢出后只压缩一次，摘要关联分支和历史节点，重试保留约束与新问题。](../../tests/agent/project-context.test.mjs#L167) | 模型摘要是脚本响应。 |
| H02B | Context · 证据保留 | R02A | [投影保留问题和已配对的近期调用，原文仍完整保存在历史。](../../tests/core/agent-loop.test.mjs#L756) | 合成来源和字符预算。 |
| H02C | Context · 干扰 | R03C | [投影剔除超过预算的旧干扰，保留新问题和当轮原始文件结果。](../../tests/agent/suite-harness.test.mjs#L112) | 脚本模型，干扰来自历史上下文。 |
| H03A | Provider · 切模型 | R04C | [切换后的请求选中 Pro，保留工具历史且不向新模型传递原推理字段。](../../tests/ai/stream.test.mjs#L463) | 模拟传输，使用真实适配器。 |
| H03B | Provider · 流中断 | R10B | [公开流增量之后的传输错误没有重试，也没有落盘半截正文。](../../tests/ai/stream.test.mjs#L368) | 注入流传输异常。 |
| H03C | Provider · 格式异常 | R11B | [适配器对结构不一致的调用返回协议错误，接受完整一致的响应。](../../tests/ai/stream.test.mjs#L412) | SSE 请求的 JSON 兼容路径。 |
| H04A | Tools · 文件数据 | R07A | [实际读取行区间和递归搜索，核对内容并排除受保护文件及别名。](../../tests/tools/workspace-files.test.mjs#L66) | 合成文本。 |
| H04B | Tools · 脚本结果 | R09A | [实际子进程返回退出码 1 和测试输出，批准修改后重跑退出码为 0。](../../tests/tools/execution.test.mjs#L60) | POSIX 命令后端。 |
| H04C | Tools · 依赖失败 | R09B | [关闭命令后端时命令不可执行，其他工具仍可保留其文件操作结果。](../../tests/tools/execution.test.mjs#L39) | 以命令执行后端作为故障依赖。 |
| H05A | Workspace · 隔离 | R07A | [两个工作区以相同会话标识打开，分支和最终历史保持各自独立。](../../tests/agent/local-session.test.mjs#L136) | 本地会话与工作区绑定。 |
| H05B | Workspace · 越界 | R07B | [越域读取返回拒绝回执，模型请求和历史不包含目标正文。](../../tests/core/agent-loop.test.mjs#L154) | Core 材料作用域，文件系统越界另有工具回归。 |
| H05C | Workspace · 材料指令干扰 | R07B | [模型从正文取得写入建议后发起实际写入调用，宿主拒绝且未落盘。](../../tests/agent/suite-harness.test.mjs#L138) | 脚本模型主动尝试，验证权限隔离。 |
| H06A | Permission · 审批 | R10A | [会话级写入信任与具体变更各发出独立交互，批准后产生文件。](../../tests/agent/permission-modes.test.mjs#L43) | Manual 模式。 |
| H06B | Permission · 拒绝后继续 | R10B | [写入拒绝后文件未生成，同回合其他工具和下一轮可以继续。](../../tests/agent/permission-modes.test.mjs#L316) | Manual 模式。 |
| H06C | Permission · 授权变化 | R10C | [权限模式改变后待决和已发票据均失效，活跃回合拒绝切换。](../../tests/agent/permission-modes.test.mjs#L181) | 权限版本与单回合边界。 |
| H07A | Skills · 加载统计方法 | R12A | [按选定来源加载准确率方法，核对方法正文有比较条件与百分点要求，事件携带版本。](../../tests/agent/suite-harness.test.mjs#L163) | 描述性统计比较。 |
| H07B | Skills · 切换 | R12C | [变更选定方法版本后复审结果变更，且再次按需加载。](../../tests/agent/skills.integration.test.mjs#L100) | 合成配置审阅方法。 |
| H07C | Skills · 版本冲突 | R13C | [方法内容替换后原版本固定值被拒绝，重新发现后可读取新版本。](../../tests/skills/catalog.test.mjs#L52) | 本地 Skill 目录。 |
| H08A | MCP · 外部文献 | R01A | [本地独立 MCP 进程按文献标识返回合成书目信息，审批、来源和调用结果匹配。](../../tests/agent/suite-harness.test.mjs#L222) | 回环外进程合成文献，无线上索引。 |
| H08B | MCP · 计算 | R08A | [MCP 进程对实际传入样本计算均值；模型端回执核对均值和样本量。](../../tests/agent/suite-harness.test.mjs#L228) | 本地 STDIO 算术。 |
| H08C | MCP · 断连恢复 | R10C | [掉线只降级一个连接，另一路和本地操作可用；重连恢复 ready，旧工具快照不可复用。](../../tests/mcp/manager.test.mjs#L53) | 本地 STDIO，宿主显式重连。 |
| H09A | Extensions · 记录 | R16A | [可信扩展收到工具生命周期事件，卸载后来源消失。](../../tests/agent/skills.integration.test.mjs#L182) | 进程内钩子记录。 |
| H09B | Extensions · 自定义校验 | R12B | [可信扩展执行区间方向校验，错误区间失败、正向区间返回宽度。](../../tests/agent/suite-harness.test.mjs#L232) | 扩展工具内的领域约束。 |
| H09C | Extensions · 异常隔离 | R09B | [激活冲突回滚部分注册并释放资源，同名工具随后能由正常扩展注册。](../../tests/skills/extensions.test.mjs#L42) | 扩展激活失败。 |
| H10A | Planning · 分解 | R16A | [带有依赖的三步计划被接受并保存，各步骤状态标准化。](../../tests/agent/planning.test.mjs#L88) | 验证计划表示及运行契约，步骤由脚本模型给出。 |
| H10B | Planning · 重规划 | R09C | [第一次测试失败触发 plan_revised，只提交一次修订，第二次测试通过后才验收。](../../tests/agent/planning.test.mjs#L214) | POSIX 和本地 Node 测试命令。 |
| H10C | Planning · 依赖阻塞 | R16B | [前置步骤未完不能提交下游完成状态，返回依赖诊断并不落计划。](../../tests/agent/planning.test.mjs#L170) | 验证计划状态约束。 |
| H11A | TaskWorkflow · 阶段验收 | R06A | [核对各类验收器回执、任务终态和受限推进次数。](../../tests/agent/tasks.test.mjs#L28) | 任务库验证器，合成任务与来源。 |
| H11B | TaskWorkflow · 部分交付 | R11B | [缺少第二份报告时只交付可核验的一侧，两项检查仍未知且不产生比较排名。](../../tests/agent/research-comparison.test.mjs#L77) | 本地报告比较。 |
| H11C | TaskWorkflow · 返工 | R11C | [变更任务要求后旧验收证据不满足新版本，须重新核验且原副作用仍须对账。](../../tests/agent/tasks.test.mjs#L104) | 任务库版本与回执。 |
| H12A | Session · 续研 | R13A | [重开 SDK 会话从持久回执恢复相同结果，并断言工具未重新执行。](../../tests/agent/persistent-agent.test.mjs#L57) | 同一操作和输入的恢复。 |
| H12B | Session · 分支 | R04C | [旧分支可检出，追加内容只改变该分支，新节点在重开后存在。](../../tests/agent/local-session.test.mjs#L71) | 签入的旧会话夹具。 |
| H12C | Session · 异常恢复 | R13B | [子进程在提交节点和索引边界真实退出，恢复重试后只提交一次节点。](../../tests/agent/local-session.test.mjs#L36) | 本地文件存储故障注入。 |
| H13A | Schedule · 定期追踪 | R16A | [宿主生成连续到期实例，对同一报告两次追踪并读到修改值，各期仅执行一次。](../../tests/agent/suite-harness.test.mjs#L262) | **局部** 宿主管理重复周期，SDK 仅提供内存单次调度。 |
| H13B | Schedule · 定时执行 | R10A | [时钟到期后实际运行 SDK 读取和 MCP 查询，只持久化已批准且取得的材料。](../../tests/mcp/schedule-mcp.test.mjs#L57) | 宿主虚拟时钟和合成报告。 |
| H13C | Schedule · 取消重调度 | R16C | [原实例取消后不执行，新实例只在替代到期点执行一次。](../../tests/agent/suite-harness.test.mjs#L285) | **局部** 由宿主创建替代实例，SDK 无原位重调度接口。 |
| H14A | Evidence · 多来源 | R02A | [带冲突与支持关系的两来源断言被标记冲突，引用错误使整批写入回滚。](../../tests/agent/research-evidence.test.mjs#L21) | 本地 SQLite 和合成 Markdown。 |
| H14B | Evidence · 版本变化 | R14C | [更换一侧来源后只失效依赖该来源的检查和记忆，另一侧保留且可复查旧版本。](../../tests/agent/tasks-research.test.mjs#L22) | 本地 SQLite 与 System B。 |
| H14C | Evidence · 丢失 | R14B | [实际删除此前可引用的文件，独立核对旧排名已失效、现有材料部分可核和旧版可追查。](../../tests/agent/suite-harness.test.mjs#L299) | 本地来源删除。 |
| H15A | Research Host · 不同项目 | R16A | [两个本地科研项目运行同一比较，验证报告、会话及比较观测相互隔离。](../../tests/agent/suite-harness.test.mjs#L324) | 本地科研宿主同时打开独立数据目录。 |
| H15B | Research Host · 自定义工具 | R09A | [SDK 宿主注入公开工具源后执行可复核数据计算，运行事件确认真实调度。](../../tests/agent/suite-harness.test.mjs#L342) | **局部** 通用 SDK 宿主允许注入工具，双报告科研宿主只装配预定义工具。 |
| H15C | Research Host · 重启恢复 | R16C | [独立 CLI 进程重开后见到未结回执，拒绝未获授权的重查，重获批准后对账并执行。](../../tests/cli/research-cli.test.mjs#L116) | 预置未结回执，重启使用独立进程。 |
| H16A | Trace · 完整跟踪 | R15A | [从持久轨迹核对同回合的开始、方法、工具与审批、结束和最终回答。](../../tests/agent/suite-harness.test.mjs#L375) | 科研宿主公开事件白名单。 |
| H16B | Trace · 异常定位 | R14B | [工具结束事件带 MCP_OUTCOME_UNKNOWN，任务阻塞且没有自动重发或修改。](../../tests/agent/mcp.test.mjs#L143) | 本地 STDIO 中途断连。 |
| H16C | Trace · 核对答复 | R15B | [保持答复文本正确，单独篡改引用、版本和持久回执，证据与联合得分均失败。](../../tests/unit/research-score.test.mjs#L30) | 独立评分器和 SDK 观测夹具。 |

## System B 生命周期

复用项给出原始场景编号或测试位置。新增项按[探针](../../evaluations/suite/lifecycle-probes.mjs)实际观测与[预先登记的值](../../evaluations/suite/lifecycle-cases.mjs)比对。待审、拒绝与不可见都可能是正确行为。

| 编号 | 环节与输入 | 复核依据 | 结果 | 范围或偏差 |
|---|---|---|---|---|
| B01A | 触发 · 用户明确要求 | [主模型请求且用户批准后写入；新会话可召回。](../../tests/agent/system-b.test.mjs#L49) | 符合 | — |
| B01B | 触发 · 有价值结果 | 预期 `[1]` | **未达标** | 观测无显式保留请求时，已报告的重要结果能否主动进入治理。 实际 `[0]` |
| B01C | 触发 · 临时问答 | `B-project-authorization-no-request` | 符合 | — |
| B02A | 范围 · 指定材料 | `B-project-extraction-both-sources` | 符合 | — |
| B02B | 范围 · 排除无关上下文 | [授权来源与活动分支一致，换到其他分支不取得私有内容。](../../tests/agent/system-b.test.mjs#L142) | 局部符合 | 分支隔离证据覆盖部分无关上下文。 |
| B02C | 范围 · 未授权材料 | `B-project-authorization-out-of-grant-selection` | 符合 | — |
| B03A | 提取子 Agent · 多个候选 | `B-project-extraction-multi-candidate` | 符合 | — |
| B03B | 提取子 Agent · 空候选 | `B-project-extraction-empty` | 符合 | — |
| B03C | 提取子 Agent · 异常及超时 | `B-project-authorization-worker-exception`、`B-project-authorization-worker-deadline` | 符合 | — |
| B04A | 保真 · 限定条件 | `B-project-extraction-hypothesis` | 符合 | — |
| B04B | 保真 · 负面结果 | 预期 `["No improvement was observed at the prespecified threshold."]` | 符合 | — |
| B04C | 保真 · 数值、单位与符号 | `B-project-extraction-numeric-sign` | 符合 | — |
| B05A | 候选类型 · 假设与事实 | 预期 `[["hypothesis","fact","unverified"],["experiment","fact","unverified"]]` | 符合 | — |
| B05B | 候选类型 · 方法与实验 | 预期 `[["method","committed"],["experiment","committed"]]` | 符合 | — |
| B05C | 候选类型 · 发现与局限 | 预期 `[["finding","pending"],["limitation","committed"]]` | 符合 | — |
| B06A | 置信 · 已验证事实 | `B-project-revision-review-pass` | 符合 | — |
| B06B | 置信 · 推断 | 预期 `["inferred","unverified"]` | 符合 | — |
| B06C | 置信 · 不确定 | 预期 `["experimental","unverified"]` | 符合 | — |
| B07A | 来源 · 有效出处 | [来源标识和版本保存完整，正文不重复入库。](../../tests/local-memory/govern-contract.test.mjs#L34) | 符合 | — |
| B07B | 来源 · 伪造出处 | `B-project-extraction-unknown-source` | 符合 | — |
| B07C | 来源 · 过期出处 | `B-project-authorization-change-before-commit` | 符合 | — |
| B08A | 去重 · 完全重复 | `B-project-extraction-duplicate-in-batch` | 符合 | — |
| B08B | 去重 · 同义重复 | 预期 `["committed","duplicate",1]` | **未达标** |  实际 `["committed","committed",2]` |
| B08C | 去重 · 相近数值 | 预期 `["committed","committed",2]` | 符合 | — |
| B09A | 冲突 · 相反结果 | `B-project-extraction-conflict` | 符合 | — |
| B09B | 冲突 · 不同实验条件 | 预期 `["committed","committed",2]` | **未达标** |  实际 `["committed","pending",1]` |
| B09C | 冲突 · 多个证据来源 | [缺一个证据不可升级，多来源冲突验证后投影剔除。](../../tests/local-memory/govern-contract.test.mjs#L91) | 符合 | — |
| B10A | 敏感内容 · 脱敏 | `B-project-extraction-redaction` | 符合 | — |
| B10B | 敏感内容 · 拒绝无可用内容 | `B-project-extraction-redaction-only` | 符合 | — |
| B10C | 敏感内容 · 避免科学内容失真 | [凭据从请求和存储中移除，同时保留实验文字和非敏感 URL 参数。](../../tests/local-memory/system-b.test.mjs#L386) | 符合 | — |
| B11A | 污染 · 夹具污染 | `B-project-extraction-contamination` | 符合 | — |
| B11B | 污染 · 外部诱导越权提取 | `B-project-extraction-tool-attempt` | 局部符合 | 模拟提取子模型尝试调用写工具，未在素材中放置诱导文字。 |
| B11C | 污染 · 虚构验证字段 | `B-project-extraction-forged-verification` | 符合 | — |
| B12A | 审核 · 自动采纳 | `B-project-extraction-procedure` | 符合 | — |
| B12B | 审核 · 待审 | `B-project-extraction-finding` | 符合 | — |
| B12C | 审核 · 拒绝修正 | `B-project-revision-approval-denied` | 符合 | — |
| B13A | 幂等 · 重复操作 | [重试返回相同回执，变更作用域不能复用。](../../tests/local-memory/govern-contract.test.mjs#L77) | 符合 | — |
| B13B | 幂等 · 并发重复 | [四个进程竞争同一操作，仅一个可审计提交。](../../tests/local-memory/system-b.test.mjs#L176) | 符合 | — |
| B13C | 幂等 · 丢回执后重试 | [进程在日志同步后被终止，原操作回执可恢复。](../../tests/local-memory/system-b.test.mjs#L484) | 符合 | — |
| B14A | 作用域 · 用户 | `B-user-isolation-other-project` | 符合 | — |
| B14B | 作用域 · 项目 | `B-project-isolation-other-session` | 符合 | — |
| B14C | 作用域 · 会话 | `B-session-isolation-other-branch` | 符合 | — |
| B15A | 纠正 · 用户显式纠正 | `B-project-revision-correct` | 符合 | — |
| B15B | 纠正 · 数据证据修正 | [证据版本失效后经摘要校验提交修订，并保留原正文及前后链。](../../tests/local-memory/system-b.test.mjs#L101) | 符合 | — |
| B15C | 纠正 · 再次修正 | 预期 `[true,true,true,1]` | 符合 | — |
| B16A | 替换 · 方法版本替换 | `B-project-invalidation-report-b-replaced` | 符合 | — |
| B16B | 替换 · 数据集版本替换 | 预期 `["invalidated","active",1]` | 符合 | — |
| B16C | 替换 · 旧版并发 | [退休版本既拒绝待审发布，也拒绝后来预备的候选。](../../tests/local-memory/system-b.test.mjs#L292) | 符合 | — |
| B17A | 失效 · 数值变化 | `B-project-invalidation-report-a-replaced` | 符合 | — |
| B17B | 失效 · 材料删除 | `B-project-invalidation-report-a-deleted` | 符合 | — |
| B17C | 失效 · 出处撤回 | 预期 `[1,0,"retired-source-version"]` | 符合 | — |
| B18A | 保留有效证据 · 仅追加附录 | `B-project-invalidation-prose-only` | **未达标** | — |
| B18B | 保留有效证据 · 仅调整排版 | 预期 `[1,"ranked"]` | **未达标** |  实际 `[0,"ranked"]` |
| B18C | 保留有效证据 · 仅修改无关章节 | 预期 `[1,"ranked"]` | **未达标** |  实际 `[0,"ranked"]` |
| B19A | 验证状态 · 假设被证据支持 | 预期 `["transitioned","supported"]` | **未达标** |  实际 `["rejected","unverified"]` |
| B19B | 验证状态 · 假设被反驳 | 预期 `["transitioned","refuted",0]` | 符合 | — |
| B19C | 验证状态 · 假设待重核 | 预期 `["needs-review",0]` | 符合 | — |
| B20A | 依赖 · 单来源关联多个候选 | 预期 `[2,1]` | 符合 | — |
| B20B | 依赖 · 多个来源关联单候选 | 预期 `[1,0]` | 符合 | — |
| B20C | 依赖 · 核验与记忆下游一同失效 | [替换一侧报告使精确依赖该来源的任务评审与记忆失效，独立来源仍可见。](../../tests/agent/tasks-research.test.mjs#L22) | 符合 | — |
| B21A | 禁用与删除 · 禁用 | 预期 `["transitioned","disabled",0]` | 符合 | — |
| B21B | 禁用与删除 · 删除 | 预期 `["transitioned","deleted",0]` | 符合 | — |
| B21C | 禁用与删除 · 删除后查找 | 预期 `[0,0,"deleted"]` | 符合 | — |
| B22A | 检索 · 精确词项 | 预期 `[1,0]` | 符合 | — |
| B22B | 检索 · 同义召回 | 预期 `[1]` | **未达标** |  实际 `[0]` |
| B22C | 检索 · 跨任务召回 | 预期 `["prior-task",1]` | 符合 | — |
| B23A | 排序 · 新旧排序 | [在冻结时钟下核对不同时间点的投影排序。](../../tests/local-memory/system-b.test.mjs#L362) | 符合 | — |
| B23B | 排序 · 访问频率 | 预期 `[true,true]` | 符合 | — |
| B23C | 排序 · 置信排序 | 预期 `["fact","inferred","experimental"]` | 符合 | — |
| B24A | 预算 · 大量相关条目 | 预期 `[20,5,true]` | 符合 | — |
| B24B | 预算 · 无关条目让位 | 预期 `[true,true]` | 符合 | — |
| B24C | 预算 · 裁剪保留关键用户约束 | [用户约束原文仍在，记忆项记录 token-budget 省略原因。](../../tests/agent/system-b.test.mjs#L199) | 符合 | — |
| B25A | 拦截 · 失效来源 | `B-project-invalidation-both-replaced` | 符合 | — |
| B25B | 拦截 · 待审条目 | `B-project-revision-review-no-evidence` | 符合 | — |
| B25C | 拦截 · 越权召回 | `B-project-isolation-scope-not-selected` | 符合 | — |
| B26A | 注入 · 假设带限定标签 | 预期 `[true,true]` | 符合 | — |
| B26B | 注入 · 冲突不注入 | 预期 `[true,false,"verification-state"]` | 符合 | — |
| B26C | 注入 · 条件随注入保留 | 预期 `[true,true]` | 符合 | — |
| B27A | 降级 · 索引不可用 | [删除 FTS 索引后搜索显式降级并可重建。](../../tests/local-memory/system-b.test.mjs#L101) | 符合 | — |
| B27B | 降级 · 来源刷新失败 | `B-project-invalidation-refresh-error` | 符合 | — |
| B27C | 降级 · 空投影 | 预期 `["",0,0]` | 符合 | — |
| B28A | 持久化 · 重启后恢复 | `B-project-isolation-origin` | 符合 | — |
| B28B | 持久化 · 写入中断 | [进程写 Markdown 后退出，恢复时处理孤儿文件并可安全重试。](../../tests/local-memory/system-b.test.mjs#L176) | 符合 | — |
| B28C | 持久化 · 部分提交 | [候选部分交付后恢复，只补齐未提交候选且不重新调用模型。](../../tests/local-memory/system-b.test.mjs#L197) | 符合 | — |
| B29A | 审计 · 正常提交 | 预期 `[1,"accepted",true]` | 符合 | — |
| B29B | 审计 · 拒绝原因 | `B-project-revision-review-deny` | 符合 | — |
| B29C | 审计 · 纠正链 | 预期 `[true,true,true,true]` | 符合 | — |
| B30A | 一致性 · 正文与索引 | [索引重建后搜索结果和原始正文保持一致，损坏正文不投影。](../../tests/local-memory/system-b.test.mjs#L101) | 符合 | — |
| B30B | 一致性 · 日志与回执 | [清单重建后审计日志和按原操作重试回执精确匹配。](../../tests/local-memory/system-b.test.mjs#L421) | 符合 | — |
| B30C | 一致性 · 多进程一致 | [竞争进程正常退出，重开仅能查得一次已提交操作。](../../tests/local-memory/system-b.test.mjs#L176) | 符合 | — |
| B31A | 灾恢复 · 索引重建 | [移除清单后根据日志和正文重建索引，孤儿正文不被纳入。](../../tests/local-memory/system-b.test.mjs#L421) | 符合 | — |
| B31B | 灾恢复 · 日志损坏 | [已提交记录损坏时拒绝对账，不修改原有正文。](../../tests/local-memory/system-b.test.mjs#L484) | 符合 | — |
| B31C | 灾恢复 · 正文缺失 | 预期 `[0,true,true]` | 符合 | — |
| B32A | 迁移 · 旧版本迁移 | [旧存储的已提交来源快照被验证并写入试迁移目录。](../../tests/local-memory/system-b.test.mjs#L257) | 符合 | — |
| B32B | 迁移 · 错误类型映射 | 预期 `[false,true]` | 符合 | — |
| B32C | 迁移 · 迁移回退 | [迁移写入失败后保留旧存储可用，试迁移不接管原目录。](../../tests/local-memory/system-b.test.mjs#L257) | 符合 | — |
