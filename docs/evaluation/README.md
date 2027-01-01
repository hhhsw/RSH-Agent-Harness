# 评测

2026 年 12 月 30 日，使用 DeepSeek Flash 对 18 个已见科研任务做配对实测。Baseline Agent 严格通过 **24/54（44.44%）**，RSH Agent 严格通过 **48/54（88.89%）**。差值为 **44.44 个百分点**，按题配对重采样的 95% 区间为 **[25.93, 62.96] 个百分点**。

- [结果与逐题统计](paired-18.md)包含评分、成本、失败、人工待判及解释边界。
- [实验设计与实际接线](e2e.md)说明 Baseline Agent、RSH Agent 的实现及共用条件。
- [108 次试次和 186 个阶段的脱敏数据](../../evaluations/paired-ld/trials.json)可用 Node.js 离线复算。脚本无需安装项目依赖、提供凭据或请求模型。

```sh
node evaluations/paired-ld/recompute.mjs --verify
```

结果衡量单模型在这 18 个已见任务上的两套组合。两组同时改变执行控制和记忆后端，无法隔离 RSH Provenance 的单独贡献或推断未见任务表现。

## 论文来源

三篇论文的原文链接固定到 arXiv v2。下表列出冻结摘录采用的 miniImageNet 5-way 1-shot 准确率。P2 和 P3 的 `±` 表示 95% 置信区间半宽，均基于 600 个测试 episode。

| 论文（原文 PDF） | 摘录位置与结果 | 对应任务 |
| --- | --- | --- |
| P1 · [Matching Networks for One Shot Learning](https://arxiv.org/pdf/1606.04080v2) | 第 7 页表 2，46.6%，余弦相似度（FCE），有微调。 | [T01 实验路线比较](tasks.md#t01) · [T14 文献综述更新](tasks.md#t14) |
| P2 · [Prototypical Networks for Few-shot Learning](https://arxiv.org/pdf/1703.05175v2) | 第 6 页表 2，49.42% ± 0.78 个百分点，欧氏距离，30-way 训练，无微调。 | [T01 实验路线比较](tasks.md#t01) · [T03 复现差异核查](tasks.md#t03) · [T07 原型网络分类](tasks.md#t07) · [T14 文献综述更新](tasks.md#t14) |
| P3 · [A Closer Look at Few-shot Classification](https://arxiv.org/pdf/1904.04232v2) | 第 7 页表 1，`ProtoNet#` 的 `Ours` 列为 47.74% ± 0.84 个百分点，使用 Conv-4 和 30-way 训练。`Reported` 列的 49.42% 转引自 P2。 | [T01 实验路线比较](tasks.md#t01) · [T03 复现差异核查](tasks.md#t03) · [T14 文献综述更新](tasks.md#t14) |

实测输入为[冻结摘录](../../evaluations/suite/papers.json)及各题提供的材料。T07 在给定嵌入上实现分类步骤，评测范围不包含全文问答或 miniImageNet 训练复现。可将用于查阅的 PDF 放入 `evaluations/suite/papers/`，按冻结摘录中的 SHA-256 核对版本。评测结果复算无需本地 PDF。
