import { createAgent } from '../../../packages/agent/dist/index.js';

const [workspace, storageDirectory] = process.argv.slice(2);
const session = await createAgent({
  workspace, storage: 'local', storageDirectory, sessionId: 'interrupted',
  writeTrust: 'exclusive', interaction: { async request() { return { kind: 'approve', allowed: true }; } },
  model: { async complete() {
    return { finishReason: 'tool-calls', calls: [{
      callId: 'write-once', name: 'write', arguments: { path: 'result.md', content: 'Committed result\n' },
    }] };
  } },
});
// 在真实写工具已发出回执事件时强杀进程，在下次启动中检验已发布文件与未完回合的恢复。
session.subscribe(event => {
  if (event.type === 'tool_receipt') process.kill(process.pid, 'SIGKILL');
});
await session.prompt('record this result once');
throw new Error('The committed workspace write did not reach the crash boundary');
