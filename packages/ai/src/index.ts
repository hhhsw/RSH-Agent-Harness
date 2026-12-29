// 包入口只暴露模型注册表，SSE 帧解析保留在适配层内部。
export { createModelRegistry } from './registry';
export type { ModelRegistry, ModelRegistryOptions } from './registry';
