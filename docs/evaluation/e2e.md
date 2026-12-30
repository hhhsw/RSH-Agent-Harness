# 实验设计与实际接线

[评测入口](README.md) · [18 项任务说明](tasks.md) · [实测结果](paired-18.md)

Baseline Agent 采用基础循环与直接记忆，归档编号为 L。RSH Agent 采用科研执行框架与默认 RSH Provenance 记忆治理，归档编号为 D。

## 两组共用条件

两组在同一批次重新执行 18 个已见任务。每题三对，每对相邻运行，逐对交替先行组，L 和 D 各先行 27 对。总计 108 次试次、186 个阶段。每次试次使用独立目录。显式重启后两组都从新对话开始。L 的新 worker 初始化空消息历史，D 的新 worker 在同一试次目录中用新会话 ID 创建 SDK 会话。跨进程接续依赖宿主交接的工作文件、适用的检查点和本组的持久记忆。 [任务输入](../../evaluations/e2e/tasks.mjs) · [试次驱动](../../evaluations/e2e/driver.mjs) · [SDK 会话创建](../../packages/agent/src/create-agent.ts)

共用同一 DeepSeek Flash（冻结清单记录的服务版本为 `DeepSeek-V4.1-Flash-1214`），关闭思考，单并发。每阶段外层上限为 180 秒、20 次请求、累计输入 96,000 token、每次输出 4,096 token、48 次工具调用。D 的独立记忆提取也经过同一计量和费用账本。两组获得相同公开任务合同、合成或公开材料、工具定义、只读输入限制和隔离执行环境。工具为 `list_files`、`read_file`、`write_file`、`run_js`，由同一实验工具实现。D 的阶段内执行控制可进一步限制何时提供或调用这些工具。 [计量实现](../../evaluations/e2e/provider.mjs) · [实验工具](../../evaluations/e2e/tools.mjs) · [DeepSeek 对话接口](https://api-docs.deepseek.com/api/create-chat-completion/)

运行复用本仓库 MIT 许可下的 Agent 0.2.0、Core 0.1.0 和 Memory 0.1.0。宿主使用 Node.js 24.12.0 子进程和 IPC。适用程序及公开和隐藏输入的复跑使用 Docker Engine 29.10.2 的无外部网络容器，固定镜像为 `node@sha256:929c026d5a4e4a59685b3c1dbc1a8c3eb090aa95373d3a4fd668daa2493c8331`。部分任务使用固定字节的 Iris 数据，随数据保留 CC BY 4.0 归属及版本摘要。 [MIT 许可证](../../LICENSE) · [Iris 数据出处](../../evaluations/e2e/fixtures/iris-source.txt) · [隔离实现](../../evaluations/e2e/sandbox.mjs) · [Node.js IPC](https://nodejs.org/download/release/v24.12.0/docs/api/child_process.html#child_processforkmodulepath-args-options) · [Docker 网络隔离](https://docs.docker.com/engine/network/drivers/none/)

## Baseline Agent（L）

1. **组成上下文。** 取共用系统角色、进程内普通消息历史和当前阶段用户提示。当前提示由公开任务合同、适用的连续性材料、可用的召回正文以及收尾提议提示组成。发送前移除旧阶段提示中曾注入的记忆正文，当前阶段保留已召回的正文。进程正常存续时，模型可以看到此前的模型消息和工具回执。
2. **调用工具并结束。** 发起主模型请求，将助手回复加入历史。对已注册的工具调用逐个解码参数，通过共用的 `executeToolCall` 和实验工具执行，追加带调用 ID 的成功结果或错误。模型可继续读、写或重算。达到工具上限后停止提供工具，轮数和阶段预算仍受宿主约束。正常结束要求模型返回 `stop`，且去除记忆提议后仍有答复正文。截断、阶段报错和轮次耗尽均保留终态。报告可由外部评分器判失败，L 的循环没有 SDK 验收反馈或定向纠偏。
3. **提议与授权。** 宿主为当前阶段签发一次性收尾机会。模型自主选择是否给出一条 `MEMORY:` 提议，也可明确拒绝。写入必须有该阶段真实、成功的 `read_file` 回执，且回执正文仍与当前文件匹配。宿主计算并记录来源版本。当前报告的验收状态可进入机会审计，普通直接记忆的提交由有效提议和已观察到的读取决定。
4. **写入与召回。** 宿主将提议正文、阶段与来源版本直接放在试次内的 JSON 存储表头，以临时文件和原子替换提交。后续阶段包括重启阶段会重新打开该文件，按新条目优先和正文预算插入当前提示，并提醒复核当前材料。召回记录统计已经换版或删除的来源，但仍可投影相应条目。L 没有独立模型提取请求，也没有基于来源变更的召回阻断。

[基础循环与提示](../../evaluations/e2e/worker.mjs) · [直接记忆实现](../../evaluations/e2e/memory.mjs) · [实际接线差异](../../evaluations/paired-ld/worker-wiring.patch)

## RSH Agent（D）

D 使用 SDK 会话、阶段执行控制、证据提交、交付合同检查及受限纠偏。宿主按调用节点和调用 ID 追踪提交回执。交付检查可区分报告、程序执行回执和当前输入版本，失败后在阶段剩余预算内请求修正。两组运行相同评分器，D 在运行时只能看到公开合同和根据当前证据生成的反馈。 [SDK 调用与回执](../../evaluations/e2e/worker.mjs) · [科研合同检查](../../packages/agent/src/tasks/research-contract.ts)

D 的记忆提议触发同一账本内的独立模型提取。RSH Provenance 校验并治理候选，按来源更新与读取权限选择可用记忆，按查询与预算投影正文及引用。默认版本对来源变更执行重检或失效。配对使用 P5 默认选项，`coverage`、自适应执行、版本化上下文投影和额外记忆策略均未启用。 [RSH Provenance 评测装配](../../evaluations/e2e/memory.mjs) · [P5 默认选项](../../evaluations/e2e/research-options.mjs) · [治理源码](../../packages/memory/src/system-b/governance.ts)

## 核对接线与评分

冻结运行的唯一评测源码差异为 [worker 补丁](../../evaluations/paired-ld/worker-wiring.patch)。外层试次配置只给 L 传入 `dependencies.directMemory: true`，令原简单循环使用普通直接记忆适配器和记忆消息过滤。补丁在 P5 基础执行路由以外拒绝该开关，并为 L 关闭记忆引用的定向纠偏。D 沿用原生路由及默认选项。仅阅读或计算补丁无需改动本仓库。在仓库根目录运行以下命令，可将补丁应用到标准输出并对照冻结运行记录的 SHA-256。

```sh
patch -s -o /dev/stdout evaluations/e2e/worker.mjs < evaluations/paired-ld/worker-wiring.patch | shasum -a 256
```

所得校验值应为 `42ca28506b8acc513e5c50c447d9a74838129bb275559963cb53dbca6c62e412`。封网脚本检验确认 L 的接线与所复用的直接记忆适配器写入相同两条记录，重启后各有三个序列化请求携带相同正文。正式结果中的记忆提议来自模型自主生成。该补丁和校验值供核对这一个接线改动。在线调度、冻结清单、原始轨迹和账本保留在原运行归档。

严格通过以整个试次计数，要求必要的科研判项、适用的工程交付和各阶段正常终态均通过。例如程序报告还须绑定有效执行回执。公开和隐藏输入复跑各自保留正确、错误或未执行，分母含未执行。自由文本仍待人工判读的条目单列，保留冻结原判。独立复评用同版原生评分器对 108 次原判、检查项和指标逐项核对，结果一致。公开数据提供判项汇总与状态，可独立统计。证据级复评还需要归档中的实际材料、工具输出、容器复跑记录和模型轨迹。 [评分入口](../../evaluations/e2e/grader.mjs) · [复跑实现](../../evaluations/e2e/program-replay.mjs)
