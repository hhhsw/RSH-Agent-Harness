# 本地测试场景

场景入口和固定夹具用于工程回归。构建后执行下列测试。

```sh
corepack pnpm build
node --test tests/agent/suite-*.test.mjs
```

对历史冻结文件的验证由归档校验测试覆盖。当前公开研究对照见[评测入口](../../docs/evaluation/README.md)。[论文原文与页表索引](../../docs/evaluation/README.md#论文来源)列出了 `papers.json` 中的三篇论文及其对应任务。
