# 复现实验

[自主科研任务对照](../docs/evaluation/e2e.md)独立比较基础循环、RSH、直接记忆与 System B。其分母为完整任务，单独报告，不计入既有工程场景和跨会话短答。

先按[首页](../README.md)安装依赖并构建。所有命令都在仓库根目录运行。[评价协议](../docs/evaluation/README.md)解释判分与局限，[测试清单](../docs/testing/README.md)说明各组覆盖的模块。

## 只复核已有记录

以下命令无需密钥。归档保留采集时的版本标识，部分标识来自公开快照建立之前。复核以本目录的数据和评分器为准。

```sh
out=$(mktemp -d)
node evaluations/scorecard.mjs > "$out/scorecard.json"
cmp evaluations/scorecard.json "$out/scorecard.json"
node evaluations/paired.mjs --rescore-archive > "$out/paired.json"
node evaluations/pilot.mjs --rescore-archive > "$out/pilot.json"
node --test tests/unit/workflow-pilot.test.mjs
```

- `scorecard` 核对首轮模型记录、答案与执行证据。`paired` 对比 [SDK 与最小循环](paired-sample.json)。
- `pilot --rescore-archive` 只读[首轮先导](pilot-sample.json)。最后的测试检查[第二轮 12 条脱敏观察](pilot-v2-sample.json)。两个版本的观察范围不同，须分别报告。

## 重新执行离线场景

使用独立输出目录，避免按生成表内的原始命令覆盖归档。计时与平台信息会随环境变化。

```sh
out=$(mktemp -d)
node evaluations/run.mjs > "$out/sample.json"
node evaluations/probes.mjs > "$out/probes.json"
node evaluations/research-matrix.mjs --write "$out"
node evaluations/workflow.mjs --write "$out"
node evaluations/schedule-scenarios.mjs > "$out/schedule-results.json"
node evaluations/govern.mjs --json "$out/govern-results.json" --cases "$out/govern-cases.md"
```

| 入口 | 关注点 | 样本 |
|---|---|---|
| run、probes | 固定模型对照、材料变化与作用域隔离 | [离线对照](sample.json)、[变动记录](probes.json) |
| research-matrix | 数值、条件、引用与伪造答案识别 | [比较矩阵](research-cases.md) |
| workflow | 文献、统计、复现与报告 | [工作流明细](workflow-cases.md) |
| schedule-scenarios | 到期复核与 MCP 回执 | [调度记录](schedule-results.json) |
| govern | 候选处置、重开、召回、失效与分段计时 | [治理明细](govern-cases.md) |

治理命令默认允许生成含失败项的报告。追加 `--strict` 可在存在不合格样本时返回非零状态。当前归档中仅修改附录会引起三个作用域的有效内容暂时不可用。

## 自行采集真实模型记录

仅在愿意向服务商发送合成任务并承担费用时执行。参照[配置模板](../.env.example)设置三项 AH_LLM 参数。配对对照从根目录的本地 `.env` 读取，先导实验也可使用进程环境变量。先导实验最多 96 次请求，配对对照最多 64 次。先运行单个条件可检查连接和输出。完整运行会再次包含该条件。

```sh
out=$(mktemp -d)
node evaluations/pilot.mjs --live --case reversed --arm system-b > "$out/one.json"
node evaluations/pilot.mjs --live > "$out/pilot-live.json"
node evaluations/paired.mjs --live > "$out/paired-live.json"
```

保留模型名称、日期、失败记录和预算。发布前复核脱敏情况，勿上传本地配置。服务端版本和采样可能变化，重新采集不保证逐字复现。

[扩展场景库](suite/README.md)提供科研任务、架构契约、记忆治理、消融与跨会话实验的独立入口。
