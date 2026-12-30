import { Agent, request } from 'node:http';
import { ExperimentError } from './provider.mjs';

const MAX_WIRE_BYTES = 2_000_000;

export function r46LoopbackTransport({ port, timeoutMs }) {
  const agent = new Agent({ keepAlive: false });
  return ({ id, messages, tools, maxTokens, signal }) => {
    const body = JSON.stringify({
      model: 'local-model-simulation', messages, ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
      max_tokens: maxTokens, thinking: { type: 'disabled' }, stream: false,
    });
    const length = Buffer.byteLength(body);
    if (length > MAX_WIRE_BYTES) throw new ExperimentError('R46_REQUEST_TOO_LARGE');
    const timer = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timer, signal]) : timer;
    return new Promise((resolve, reject) => {
      const transportFailure = () => new ExperimentError(signal?.aborted ? 'RUN_CANCELLED' :
        timer.aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK');
      const outgoing = request({
        hostname: '127.0.0.1', family: 4, port, path: '/v1/chat/completions', method: 'POST', agent, signal: requestSignal,
        headers: { 'content-type': 'application/json', 'content-length': length, 'x-rsh-request-id': id },
      }, incoming => {
        if (incoming.statusCode !== 200) {
          incoming.destroy();
          reject(new ExperimentError(`PROVIDER_HTTP_${incoming.statusCode}`));
          return;
        }
        const chunks = [];
        let size = 0;
        incoming.on('error', () => reject(transportFailure()));
        incoming.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_WIRE_BYTES) {
            reject(new ExperimentError('PROVIDER_RESPONSE_TOO_LARGE'));
            incoming.destroy();
          } else chunks.push(chunk);
        });
        incoming.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new ExperimentError('PROVIDER_INVALID_JSON')); }
        });
      });
      outgoing.on('error', () => reject(transportFailure()));
      outgoing.end(body);
    });
  };
}
