# 场景库运行指南

[协议与案例索引](../../docs/evaluation/suite.md) · [实测结果](../../docs/evaluation/results.md) · [历史基准](../README.md)

在仓库根目录按[使用指南](../../README.md#使用指南)完成构建。建议 Node.js 24.12.0。下列默认命令使用本机临时工作区与合成输入，不读取真实 API 密钥。工具测试会启动本地子进程。输出为 JSON，建议使用同一终端，先执行单条再执行完整矩阵。

```sh
out=$(mktemp -d)
node evaluations/suite/research.mjs --case R14A > "$out/claim.json"
node evaluations/suite/harness.mjs --case H14B > "$out/change.json"
node evaluations/suite/flagship.mjs --case F01 > "$out/review.json"
```

## 无密钥复核公开结果

```sh
node evaluations/suite/report.mjs --verify evaluations/suite/results.json
```

成功时应返回 `verified: true`、714 条离线执行记录和 3,240 条在线答题记录。离线记录由 144 条科研轨迹、48 个框架检查、96 个生命周期检查、204 条策略观测、216 条离线短答和 6 个旗舰流程组成。这里核对编号完整性、评分汇总与配对结果，不能仅凭压缩档案重建服务端推理或本地全部工具事件。

## 分组复跑

```sh
node evaluations/suite/research.mjs > "$out/research.json"
node evaluations/suite/harness.mjs > "$out/harness.json"
node evaluations/suite/strategies.mjs > "$out/strategies.json"
node evaluations/suite/lifecycle.mjs > "$out/lifecycle.json"
node evaluations/suite/long.mjs > "$out/long.json"
node evaluations/suite/flagship.mjs > "$out/flagship.json"
```

用 `node -p "require('$out/harness.json').summary"` 查看汇总。逐案查看 `rows`，从输入、工具回执和实际状态判断失败原因。时间戳、路径、UUID 与运行耗时会因环境改变。不要把 CLI 退出码当作研究假设通过的证明。

| 入口 | 如何阅读 |
|---|---|
| [科研任务](research.mjs) | 在[场景](research-cases.mjs)中按编号看输入、单独定义的预期及异常刺激，再对照[操作](research-operations.mjs)和产物回读。核查论文引用时使用[三篇来源](papers.json)。 |
| [架构契约](harness.mjs) | 每行给出关联 R 编号、[断言出处](harness-cases.mjs)、运行行号与限制。仅匹配唯一顶层事件。用例名相似、测试跳过或缺失均不能计成功。 |
| [治理机制](strategies.mjs) | `rows` 保存提取、决策、投影与审计，`calibration` 对照真实后端和完整模拟，`pairs` 逐项列出配对差异。G0–G4 对 G5，各 A 组对 REF。 |
| [生命周期](lifecycle.mjs) | 按 B 编号检查从提取到恢复的单项行为，区分已观测、仅部分覆盖及未实现能力。 |
| [跨会话](long.mjs) | 先按策略比较可见内容和预期，再看受限回答。只有明确标明在线采集的结果才属于真实模型。 |
| [旗舰流程](flagship.mjs) | 每条串联多个步骤，先看最终交付与验收，再回查上游审批、证据与记忆变化。 |

## 复用来源

评测复用仓库 MIT 许可的 TypeScript SDK、System B、本机 MCP 测试夹具与既有评分流程。测试事件按 [Node.js 24.12.0 node:test](https://nodejs.org/download/release/v24.12.0/docs/api/test.html) 读取。评测目录内独立实现的策略模拟仅供研究，不能接入生产授权路径。论文原文和本地会话不随项目分发。

`lifecycle.mjs` 在存在未达标行为时写出完整报告并返回 1。当前有 8 项偏差，批量执行时应保留该文件并检查失败原因。容量测试在同一临时项目中顺序写入 10,000 条正式记忆，按三个档位重开观察者。请预留数分钟及本地磁盘空间。

完整离线运行后，可执行 `node evaluations/suite/report.mjs --offline-only --dir "$out" > "$out/offline.json"`。运行以下三组模型后，去掉 `--offline-only` 即可生成含真实短答的汇总。保留原档案供对照。

## 真实模型短答对照

从同一批合成题生成 6 种策略的投影。模型仅看到问题与投影，不会接收本地 PDF、原始报告或标准答案。提取仍由固定模型完成，真实服务只负责读取投影并给出短答。本轮使用 [DeepSeek 官方计价](https://api-docs.deepseek.com/quick_start/pricing/) 和 [MiMo 官方计价](https://mimo.mi.com/docs/pricing)，费率会变化。重跑前核对价格、模型可用性和账单货币。

先执行无密钥预估。以下目录应由自己保管，跨进程继续时须使用同一个目录和同名检查点。

```sh
run=$(mktemp -d)
node evaluations/suite/long.mjs --live --plan --model deepseek-flash --budget-usd 2 --max-requests 1080 --repeats 5 --checkpoint "$run/deepseek-flash.jsonl"
```

下列命令会调用外部模型并产生费用。分别在进程环境中设置 `DEEPSEEK_API_KEY` 与 `MIMO_API_KEY`，使用各自的官方地址。建议为各进程仅提供对应的密钥。不要用命令行参数传入真实密钥。

```sh
node evaluations/suite/long.mjs --live --model deepseek-flash --budget-usd 2 --max-requests 1080 --repeats 5 --concurrency 8 --checkpoint "$run/deepseek-flash.jsonl" > "$out/deepseek-flash.json"
node evaluations/suite/long.mjs --live --model deepseek-v4-pro --budget-usd 6 --max-requests 1080 --repeats 5 --concurrency 8 --checkpoint "$run/deepseek-v4-pro.jsonl" > "$out/deepseek-v4-pro.json"
node evaluations/suite/long.mjs --live --model mimo-v2.6-flash --budget-usd 2 --max-requests 1080 --repeats 5 --concurrency 8 --checkpoint "$run/mimo-v2.6-flash.jsonl" > "$out/mimo-v2.6-flash.json"
```

每份检查点分别控制请求数和预算。程序按序列化消息字节加 512 的输入估计量、64 个输出 token 和给定费率预留预算。接口失败或缺失用量保留预留额。估算值不替代服务商账单。创建新检查点会开启独立预算。若进程意外停止，先核对锁文件内进程已结束、没有其他写者，再清理残留锁，保留 JSONL。已登记的未知请求不会自动重发。
