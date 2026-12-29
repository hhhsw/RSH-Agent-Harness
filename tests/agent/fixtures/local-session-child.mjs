import { writeFile } from 'node:fs/promises';
import { userTextMessage, openLocalSession } from '../../../packages/core/dist/index.js';

const [directory, workspace, phase, effect] = process.argv.slice(2);
const intent = { id: 'call-node:call-1', callId: 'call-1', tool: 'fixture-write', argumentsDigest: 'a'.repeat(64) };
const session = await openLocalSession({
  directory, workspace, sessionId: 'crash-fixture',
  checkpoint: boundary => { if (boundary === phase) process.kill(process.pid, 'SIGKILL'); },
});
if (phase === 'competing') {
  await session.close();
} else if (phase === 'effect' || phase === 'tool_receipt' || phase === 'tool_intent') {
  const receipt = await session.beginTool(intent);
  if (receipt.status !== 'started') throw new Error('Expected a new tool intent');
  // 用独占创建模拟不可安全重放的外部副作用，区分写入前意图与写入后回执。
  await writeFile(effect, 'done once', { flag: 'wx' });
  if (phase === 'effect') process.kill(process.pid, 'SIGKILL');
  await session.completeTool(intent.id, { callId: 'call-1', ok: true, value: { written: true } });
} else {
  const head = await session.activeBranch();
  await session.append(head.headNodeId, userTextMessage('crash-window'), {
    branchId: head.branchId, requestId: 'new-request', expectedVersion: head.version,
  });
}
throw new Error('Crash checkpoint was not reached');
