import { relative } from 'node:path';

// 只输出测试运行器生成的结束事件，不把子进程输出当作结果。
export default async function* report(source) {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const { name, file, line, nesting, skip, todo, details } = data;
    yield JSON.stringify({
      type, name, file: file ? relative(process.cwd(), file) : undefined, line, nesting, skip, todo,
      kind: details.type, durationMs: details.duration_ms,
      failureType: details.error?.failureType,
      errorCode: details.error?.cause?.code ?? details.error?.code,
    }) + '\n';
  }
}
