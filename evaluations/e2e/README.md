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
2. [调度器](driver.mjs)按任务、策略、模型和重复编号隔离目录。[会话](worker.mjs)负责基础循环或 SDK，[实验工具](tools.mjs)提供文件操作与容器执行，[记忆接口](memory.mjs)处理策略差异。每个阶段最多 12 次请求、累计输入预算 96,000 token、单次输出最多 1,200 token。输入预检使用字节数加余量，可能提前停止。提取请求也占额度。
3. [独立评分器](grader.mjs)在任务结束后核验交付物；[参考计算](grader-reference.mjs)不进入模型工作区。检查失败时按单元编号查看本地记录，切勿直接在宿主运行生成的脚本。
4. [统计程序](summary.mjs)按独立题聚合，输出配对差与 4,000 次任务簇重采样的百分位区间。重新统计只计算归档中的已有判定，不能代替从原始交付物重新评分。

## 付费运行先导

在受控宿主启动本地 Docker，预先取得固定镜像。通过密钥管理器向终端注入 `DEEPSEEK_API_KEY`，不要把密钥写进仓库。以下两次命令共用一个实验目录和 10 美元上限。第一条推理命令只运行一项，检查数据后第二条接续，已尝试过的单元不会自动重跑。

```sh
docker pull node@sha256:929c026d5a4e4a59685b3c1dbc1a8c3eb090aa95373d3a4fd668daa2493c8331
node evaluations/e2e/run.mjs --matrix pilot --live --budget-usd 10 --limit 1
node evaluations/e2e/run.mjs --matrix pilot --live --budget-usd 10 --concurrency 4
node evaluations/e2e/summary.mjs .data/e2e/pilot/public.json
```

[沙箱](sandbox.mjs)使用无网络、只读、非特权容器，每次仅挂载该次实验文件副本。需要能访问本地 Docker Unix 套接字和共享临时目录。没有可用镜像时先导终止。不要改成宿主直接执行。所有轨迹、模型公开答复、回执与中间产物留在本地 `.data/e2e/`，对外分享前单独检查脱敏汇总。删除账本、复制工作区另跑或并行启动其他评测不会继承原预算保护。
