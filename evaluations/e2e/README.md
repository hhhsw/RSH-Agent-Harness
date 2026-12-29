# 自主科研任务对照

先读[协议与指标](../../docs/evaluation/e2e.md)。以下命令都从仓库根目录运行。生成矩阵和重新统计均不请求模型。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
node evaluations/e2e/run.mjs --plan --matrix pilot
node evaluations/e2e/run.mjs --plan --matrix formal
node evaluations/e2e/run.mjs --plan --matrix cross
node evaluations/e2e/run.mjs --plan --matrix ablation
```

## 输入、执行与复核

1. [任务定义](tasks.mjs)给出公开交付要求和变更时点。[实验材料](fixtures/)包括原始 [Iris 数据及署名](fixtures/iris-source.txt)、待修复程序和合成材料。论文来自[三条表格记录](../suite/papers.json)。评测不扫描本机论文目录。
2. [调度器](driver.mjs)按任务、策略、模型和重复编号隔离目录。[会话](worker.mjs)负责基础循环或 SDK，[实验工具](tools.mjs)提供文件操作与容器执行，[记忆接口](memory.mjs)处理策略差异。冻结先导每阶段最多 12 次请求、累计输入预算 96,000 token、单次输出最多 1,200 token。修订版按各组相同的 20 次请求、96,000 输入、单次 4,096 输出运行。第三版的 Flash 输入预检使用半数字节向上取整加余量，低估后回退至完整字节加余量，可能提前停止。提取请求也占额度。
3. [独立评分器](grader.mjs)在任务结束后核验交付物；[参考计算](grader-reference.mjs)不进入模型工作区。检查失败时按单元编号查看本地记录，切勿直接在宿主运行生成的脚本。
4. [统计程序](summary.mjs)按独立题聚合，输出配对差与 4,000 次任务簇重采样的百分位区间。重新统计只计算归档中的已有判定，不能代替从原始交付物重新评分。

## 离线复核

```sh
node evaluations/e2e/summary.mjs evaluations/e2e-pilot-v3/public.json
node evaluations/e2e/summary.mjs evaluations/e2e-pilot-v2/public.json
node evaluations/e2e/summary.mjs evaluations/e2e-pilot/public.json
```

[第三轮](../../docs/evaluation/e2e-pilot-v3.md)来自提交 `1695126`。[修订版先导](../../docs/evaluation/e2e-pilot-v2.md)来自提交 `f9567c5`。[历史结果](../../docs/evaluation/e2e-pilot.md)来自提交 `cb58948`。要按原协议重跑，须使用该提交和独立干净的工作区。新版本的任务说明、计量与限额均有改动，不应覆盖旧实验目录或合并统计。工作区中的协议摘要或上限改变时，原账本拒绝续跑。

## 付费运行先导

以下是自行发起新实验的命令，需要单独的推理预算。历史先导授权已用完其 24 个执行名额。请在新的工作区运行，保留旧实验目录与账本。

在受控宿主启动本地 Docker，预先取得固定镜像。通过密钥管理器向终端注入 `DEEPSEEK_API_KEY`，不要把密钥写进仓库。以下两次命令共用一个实验目录和 10 美元上限。第一条推理命令只运行一项，检查数据后第二条接续，已尝试过的单元不会自动重跑。

```sh
docker pull node@sha256:929c026d5a4e4a59685b3c1dbc1a8c3eb090aa95373d3a4fd668daa2493c8331
node evaluations/e2e/run.mjs --matrix pilot --live --budget-usd 10 --limit 1
node evaluations/e2e/run.mjs --matrix pilot --live --budget-usd 10 --concurrency 4
node evaluations/e2e/summary.mjs .data/e2e/v3/pilot/public.json
```

[沙箱](sandbox.mjs)使用无网络、只读、非特权容器，每次仅挂载该次实验文件副本。需要能访问本地 Docker Unix 套接字和共享临时目录。没有可用镜像时先导终止。不要改成宿主直接执行。所有轨迹、模型公开答复、回执与中间产物留在本地 `.data/e2e/`，对外分享前单独检查脱敏汇总。删除账本、复制工作区另跑或并行启动其他评测不会继承原预算保护。

## 第三版轨迹复核

第三版执行后，使用相同版本的工作区和本地账本，在隔离容器内重跑程序。旧版的 `e2e-regrade.mjs` 仅用于前两版。已有第二轮完整记录时，可选用对应可信的第二版任务目录进行额外诊断，保留历史成绩。

```sh
node evaluations/e2e/review.mjs .data/e2e/v3/pilot
```

## 从第一、二版原始轨迹重评

使用可信的本地运行目录和对应版本的评分代码。第三个参数默认指向当前 `evaluations/e2e`；它会加载评分模块，不能指向第三方提供的未知脚本。先导复评会校验原始任务、模块和各条轨迹摘要，在容器中重新检查符合复跑条件的程序。只提供公开汇总时无法执行此步骤。

```sh
node evaluations/e2e-regrade.mjs .data/e2e/pilot .data/e2e/new-review
```

若本机保留的是历史先导轨迹，须先从冻结提交提取配套模块和论文表格，再将模块目录作为第三个参数传入。以下命令只处理本地文件，输出目录必须是新目录。

```sh
snapshot=$(mktemp -d)
git archive cb58948 evaluations/e2e evaluations/suite/papers.json | tar -x -C "$snapshot"
node evaluations/e2e-regrade.mjs .data/e2e/pilot .data/e2e/review-v1 "$snapshot/evaluations/e2e"
```

复评目录包含 `verification.json`、`repeated-tools.json`、`t16-semantic-diagnosis.json`。人工评审只读取随机编号的 `blind-review.json`，不提供 `blind-map.private.json`。检查交付文本是否自带组别线索之后再交给评审，盲评包与编号映射都留在本地。
