# 评测

2026 年 12 月 30 日，使用 DeepSeek Flash 对 18 个已见科研任务做配对实测。Baseline Agent 严格通过 **24/54（44.44%）**，RSH Agent 严格通过 **48/54（88.89%）**。差值为 **44.44 个百分点**，按题配对重采样的 95% 区间为 **[25.93, 62.96] 个百分点**。

- [结果与逐题统计](paired-18.md)包含评分、成本、失败、人工待判及解释边界。
- [实验设计与实际接线](e2e.md)说明 Baseline Agent、RSH Agent 的实现及共用条件。
- [108 次试次和 186 个阶段的脱敏数据](../../evaluations/paired-ld/trials.json)可用 Node.js 离线复算。脚本无需安装项目依赖、提供凭据或请求模型。

```sh
node evaluations/paired-ld/recompute.mjs --verify
```

结果衡量单模型在这 18 个已见任务上的两套组合。两组同时改变执行控制和记忆后端，无法隔离 RSH Provenance 的单独贡献或推断未见任务表现。
