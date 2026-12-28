/**
 * Minimal embedded agent: no database, no HTTP. A scripted model, the
 * built-in echo tool, an in-memory session and the real agent loop.
 */
import {
  agentLoopPlugin,
  createAgentFactory,
  createInMemoryAccess,
  deterministicModelPlugin,
  exampleToolsPlugin,
  memorySessionPlugin,
  recentContextPlugin,
} from '@ah/core';
import type { ModelRequest } from '@ah/core';

const access = createInMemoryAccess([{ principal: 'alice', scopeId: 'demo', sessionId: 'session-1' }]);

const blueprint = {
  profile: {
    key: 'example-agent',
    version: 1,
    rolePrompt: 'You are a terse assistant. Use the echo tool to repeat text the user asks you to repeat.',
    model: 'deterministic',
    tools: ['echo'],
    executionPolicy: { maxTurns: 4, maxToolCalls: 4, deadlineMs: 5000 },
  },
  location: 'conversation' as const,
  principal: 'alice',
  scopeId: 'demo',
  sessionId: 'session-1',
};

function lastUserText(request: ModelRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message.role !== 'user') continue;
    return message.content.filter(part => part.type === 'text').map(part => part.text).join('');
  }
  return '';
}

async function main(): Promise<void> {
  const factory = await createAgentFactory({
    // Shared: one model per factory. Tools, session and loop are instance services.
    shared: [
      deterministicModelPlugin({
        // Round 1: call echo. Round 2: answer from the committed tool result.
        respond: request => {
          const text = lastUserText(request);
          const hasResult = request.messages.some(message => message.role === 'tool');
          const match = /^repeat:\s*(.+)$/i.exec(text.trim());
          if (match && !hasResult) {
            return { finishReason: 'tool-calls', calls: [{ callId: 'call-1', name: 'echo', arguments: { text: match[1] } }] };
          }
          if (hasResult) {
            const result = request.messages.flatMap(message => message.content)
              .find(block => block.type === 'tool-result');
            return { finishReason: 'stop', text: `Echo says: ${JSON.stringify((result as { value?: { text?: string } })?.value?.text ?? '')}` };
          }
          return { finishReason: 'stop', text: `You said: ${text}` };
        },
      }),
    ],
    compose: () => [
      memorySessionPlugin(),
      exampleToolsPlugin({ tools: ['echo'] }),
      recentContextPlugin(),
      agentLoopPlugin({ blueprint, access }),
    ],
  });

  const handle = await factory.create(blueprint);
  const turn = await handle.runTurn({ text: 'repeat: hello harness' });
  console.log('outcome:', JSON.stringify(turn, null, 2));
  const history = await handle.getService('session').read(turn.status === 'completed' ? turn.trace?.headNodeId ?? null : null);
  console.log('session nodes:', history.map(node => `${node.nodeId.slice(0, 8)} ${node.message.role}`));
  await handle.dispose();
  await factory.close();
}

void main();
