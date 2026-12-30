# 科研任务评测工具

[公开配对的实验设计](../../docs/evaluation/e2e.md)描述实际运行的接线。可分享数据、接线差异与离线复算工具位于 [paired-ld](../paired-ld/)。

开发时先构建依赖的 SDK 包，再运行使用固定驱动的回归。普通回归无需模型凭据。启用实际隔离测试前，准备 [sandbox.mjs](sandbox.mjs) 固定的 Docker 镜像。

```sh
corepack pnpm build
node --test tests/agent/e2e-*.test.mjs
RSH_E2E_DOCKER_TEST=1 node --test tests/agent/e2e-*.test.mjs
```

评分器和复跑工具可以处理兼容的冻结原始归档。历史冻结检验应从独立工作区运行，恢复归档与可信清单中的原相对路径、原构建和完整证据，保持原文件摘要。公开配对数据仅提供统计字段。
