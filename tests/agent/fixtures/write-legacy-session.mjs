// Reproduce a historical fixture using the built Core from an archived checkout.
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [baseline, destination] = process.argv.slice(2);
const {
  assistantTextMessage, assistantToolCallMessage, localToolIntent,
  openLocalSession, toolResultsMessage, userTextMessage,
} = await import(pathToFileURL(resolve(baseline, 'packages/core/dist/index.js')).href);
const temporary = await mkdtemp(join(tmpdir(), 'coding-agent-legacy-fixture-'));
try {
  const workspace = join(temporary, 'workspace');
  await mkdir(workspace);
  const session = await openLocalSession({
    directory: join(temporary, 'state'), workspace, sessionId: 'legacy-session-5ddcf65',
  });
  try {
    const first = await session.append(null, userTextMessage('Legacy shared root'), { requestId: 'legacy-root' });
    await session.fork('legacy-side');
    await session.checkoutBranch('legacy-side');
    await session.append(first.nodeId, assistantTextMessage('Legacy side reply'));
    await session.checkoutBranch('main');
    const call = { callId: 'legacy-call', name: 'echo', arguments: { text: 'legacy value' } };
    const assistant = await session.append(first.nodeId, assistantToolCallMessage(undefined, [call]));
    const intent = localToolIntent(call, assistant.nodeId);
    const result = { callId: call.callId, ok: true, value: 'legacy value' };
    await session.beginTool(intent);
    await session.completeTool(intent.id, result);
    await session.append(assistant.nodeId, toolResultsMessage([result]));
  } finally {
    await session.close();
  }
  const destinationDir = join(destination, basename(session.directory));
  await mkdir(destinationDir, { recursive: true });
  const files = await readdir(session.directory, { withFileTypes: true });
  for (const entry of files.filter(item => item.isFile())) {
    await copyFile(join(session.directory, entry.name), join(destinationDir, entry.name));
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
