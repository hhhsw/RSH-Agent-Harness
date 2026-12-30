# 评测工具

公开结果与方法见[评测文档](../docs/evaluation/README.md)。对照数据可直接离线复算。

```sh
node evaluations/paired-ld/recompute.mjs --verify
```

用于开发的评分器、运行器和固定材料保存在此目录。工程回归命令见[测试指南](../docs/testing/README.md)。需要验证评分、回执或引用处理时，使用对应的回归和独立输出目录。
