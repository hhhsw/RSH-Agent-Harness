import { ModelRequestError } from '@ah/core';

const MAX_EVENT_CHARS = 1_000_000;

// 按空行切分 SSE 事件，合并同一事件内的 data 字段。读取分片可以跨越 UTF-8 字符和行边界。
export async function* readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let data: string[] = [];
  let dataChars = 0;
  let cancelling = false;
  const cancel = () => {
    if (cancelling) return;
    cancelling = true;
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal?.aborted) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch {
        if (signal?.aborted) return;
        throw new ModelRequestError('NETWORK', 'model stream was interrupted');
      }
      if (signal?.aborted) return;
      try {
        pending += decoder.decode(read.value, { stream: !read.done });
      } catch {
        throw new ModelRequestError('PROTOCOL', 'model stream contained invalid UTF-8');
      }

      // Hold a trailing CR for one read so a CRLF pair is not mistaken for an empty line.
      const heldCR = !read.done && pending.endsWith('\r');
      const lines = (heldCR ? pending.slice(0, -1) : pending).split(/\r\n|\r|\n/);
      pending = (lines.pop() ?? '') + (heldCR ? '\r' : '');
      for (const line of lines) {
        if (!line) {
          if (data.length) {
            const event = data.join('\n');
            data = [];
            dataChars = 0;
            yield event;
          }
          continue;
        }
        if (line !== 'data' && !line.startsWith('data:')) continue;
        const value = line.slice(5).replace(/^ /, '');
        dataChars += value.length + 1;
        if (dataChars > MAX_EVENT_CHARS) {
          throw new ModelRequestError('PROTOCOL', 'model stream event exceeded the size limit');
        }
        data.push(value);
      }
      if (pending.length + dataChars > MAX_EVENT_CHARS) {
        throw new ModelRequestError('PROTOCOL', 'model stream event exceeded the size limit');
      }
      if (read.done) return;
    }
  // 消费者提前结束迭代时也取消底层读取并归还 reader 锁。
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
