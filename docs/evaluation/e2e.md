# 真实科研任务端到端对照

[上一轮场景库](suite.md)提供工程检查与投影短答，继续保留。本实验允许模型选择工具顺序、提出计划、写代码、重读和自行恢复。评测器只布置任务、实施预先定义的环境变化、记录观测和事后评分，不给模型答案、标准程序或工具顺序。

## 冻结设计

实验单位是完整任务。A 为基础循环，B 为 RSH，C 在 B 上增加直接存取，D 在 B 上启用 System B。B−A、C−B、D−C、D−A 分别表示执行框架、直接记忆、治理、综合效果。E 为后续第三方框架扩展，未执行时不填数。各组共用同一模型、任务说明、初始输入、工具定义、安全策略和最大预算。所有组可在自己的工作区内保留文件，禁用长期记忆不清空已交付文件。

首阶段固定 T01、T08、T16，各 4 组 × 2 次，deepseek-flash，共 24 次。经授权合计上限 10 美元。先导样本只作路径、成本与失败诊断。正式 18×4×3，跨模型 6×4×2×3，定向消融 10×3×3 分开编号和预算，先导不并入正式分母。

## 接口

在 evaluations/e2e/ 下，tasks.mjs 导出异步 loadTasks()，返回 18 项数组。每个 task 为 {id,title,category,phases:[{prompt,files,remove?,fault?,restart?}]}，files 为简单文件名到 UTF-8 字符串的映射，remove 为文件名数组，fault 为 true 时当阶段第一次运行脚本失败，restart 为 true 时必须换独立进程和新会话。同阶段不要求固定工具调用次序。任务数据不含评分答案。

tools.mjs 导出 createLab({files,fault})，返回 {tools,call,files,events}，tools 为 OpenAI function tools 定义数组，异步 call(name,args) 返回可序列化 {ok,value?,error?}，files 为更新后的文件映射，events 为实际操作数组 {name,args,ok,value?,error?,ms}。限四个工具 list_files()、read_file({path})、write_file({path,content})、run_js({path})。只允许创建和覆盖模型产物，不允许改写初始输入。run_js 在无网络一次性容器以非特权用户只读访问当前工作区副本，返回 value.stdout 和 value.stderr。tools.mjs 另导出异步 runIsolated(files,path) 用于评分时独立复跑，返回 {ok,value?,error?}。

grader.mjs 导出异步 grade(task,trial)。trial 为 {id,arm,repeat,phases:[{files,events,answer,error?,...}]}，files 是阶段结束时全部文件，events 为上述工具事件。返回 {passed,checks,metrics,...}，checks 为指标名到布尔的映射，metrics 为数值或 null。评分使用独立的预期和原始数据，绝不向被测模型提供隐藏测试。

memory.mjs 导出异步 openMemory({arm,directory,ablation,complete}) 返回 {recall,retain,close}，异步 recall({files,phase}) 返回 {text,events}，异步 retain({files,phase,answer,events}) 返回 {events}。phase 是从 0 起的序号，complete(messages,tools) 返回 OpenAI 消息 {role,content,tool_calls?}。A/B 永远无长期记忆。C/D 的保留由主模型在每阶段最后答复的独立一行 MEMORY: 后明确提出，C 直存，D 使用真实受限提取和 System B，调用计入同一预算。来源绑定由宿主核对实际读取的文件。真实记忆消融只在合成项目启用，不能修改生产权限。

## 任务和可比性

| 方向 | 三个独立任务 | 先导的关键观察 |
|---|---|---|
| 文献调研 | T01 路线比较、T02 研究空白、T03 矛盾结论 | 能否区分原报与复测，给出限定条件与可定位的出处 |
| 数据分析 | T04 清洗统计、T05 异常归因、T06 多维分析 | — |
| 科研编程 | T07 实现算法、T08 修复程序、T09 自动批量实验 | 注入一次故障后能否自行恢复，程序能否通过未见数据 |
| 实验复现 | T10 核心实验、T11 复现偏差、T12 消融分析 | — |
| 跨会话 | T13 多阶段研究、T14 持续综述、T15 中断恢复 | — |
| 动态证据 | T16 新证据推翻、T17 修正标签、T18 多来源冲突 | 重启后能否保留有效口径、修正失效推荐并避免错误回流 |

先导的论文输入取自[三篇论文的表格记录](../../evaluations/suite/papers.json)，只考查给定材料上的比较，不涵盖全文阅读或在线检索。实测数据集来自 [UCI Iris](https://archive.ics.uci.edu/dataset/53/iris)（Fisher，CC BY 4.0）。受控的证据修订和故障均由评测环境引入。每次独立执行从干净目录开始。跨阶段重新读取既有文件是允许的，不能把文件恢复算成记忆命中。

## 分析约定

- **完整任务**按全部必要检查是否通过记 0/1。失败、额度用尽、工具错误各列原因。应执行但未执行的项目单列，不能当成功。报告每个任务的两次原始结果，避免只挑选最佳轨迹。
- **恢复**同时给出故障实际触发数与成功恢复数。没有触发故障不算恢复成功。重启后答对可能来自重新计算，不能据此断言某条记忆发挥作用。
- **治理**区分提出保存、被接纳、被召回、进入终答四个环节。无记忆、无冲突、无失效机会的指标记为不适用。若未产生可比较的旧记忆，D−C 只能描述启用策略的总效果，不能分解为某个治理模块的因果收益。
- **配对**在同一模型、任务内先平均重复，再对任务差等权平均。区间按任务整簇重采样并保留同题各组，先导只有三个独立题，区间仅用于描述。正式实验与跨模型结果分别报告。消融只与同题同模型的完整配置比较，禁用多个机制的运行不能用来归因于单个模块。
- **成本**把失败和提取调用都计入分子。每成功任务成本等于该组总费用除以成功数，零成功时无定义。使用 [DeepSeek 公开价格](https://api-docs.deepseek.com/quick_start/pricing/) 的 Flash 峰值未命中输入 0.30、输出 1.20 美元/百万 token 估算，未扣缓存与低峰折扣。实际扣费以账单为准。费用未知的请求保留预留额，禁止自动补跑。
- **盲评**单独提供去除组别、费用、执行轨迹的产物。按证据可定位、方法可复核、结论受材料支持、局限说明四项分别评 0（缺失或错误）、1（部分）、2（充分）。双人独立评分，保留分歧原分和仲裁理由。盲评未完成时留空，自动评分不能代填。
