import { ModelRequestError } from '../domain/errors';

const LABEL = 'DSML';
const SPACE = /\s/u;
const isPipe = (char: string) => char === '|' || char === '｜';

function invalidToolText(): ModelRequestError {
  return new ModelRequestError(
    'PROTOCOL',
    'The model returned an internal tool marker as answer text. No calls from this response were executed.',
  );
}

/** Keep a possible marker prefix private across provider text deltas. */
export class ToolTextGuard {
  #prefix: string[] = [];
  #state: 'text' | 'angle' | 'slash' | 'pipes' | 'label' | 'label-end' = 'text';
  #letter = 0;

  push(text: string): string {
    let safe = '';
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (this.#state !== 'text') {
        if (this.#accept(char)) continue;
        safe += this.#prefix.join('') + text.slice(start, index);
        this.#prefix = [];
        this.#state = 'text';
        start = index;
      }
      if (char === '<') {
        safe += text.slice(start, index);
        start = index;
        this.#state = 'angle';
      }
    }
    if (this.#state === 'text') return safe + text.slice(start);
    this.#prefix.push(text.slice(start));
    return safe;
  }

  finish(successful = true): string {
    if (this.#state === 'label-end') throw invalidToolText();
    return successful ? this.#prefix.join('') : '';
  }

  // 逐字符识别供应方保留的工具标记，候选前缀在能够判定之前不会发给用户。
  #accept(char: string): boolean {
    switch (this.#state) {
      case 'angle':
      case 'slash':
        if (SPACE.test(char)) return true;
        if (char === '/' && this.#state === 'angle') {
          this.#state = 'slash';
          return true;
        }
        if (!isPipe(char)) return false;
        this.#state = 'pipes';
        return true;
      case 'pipes':
        if (isPipe(char) || SPACE.test(char)) return true;
        if (char !== LABEL[0]) return false;
        this.#letter = 1;
        this.#state = 'label';
        return true;
      case 'label':
        if (char !== LABEL[this.#letter]) return false;
        this.#letter += 1;
        if (this.#letter === LABEL.length) this.#state = 'label-end';
        return true;
      case 'label-end':
        if (isPipe(char)) throw invalidToolText();
        return SPACE.test(char);
      case 'text':
        return false;
    }
  }
}

export function guardedToolText(text: string, successful = true): string {
  const guard = new ToolTextGuard();
  return guard.push(text) + guard.finish(successful);
}

export function hasToolText(text: string): boolean {
  try {
    guardedToolText(text);
    return false;
  } catch (error) {
    if (!(error instanceof ModelRequestError)) throw error;
    return true;
  }
}

/** Quote a literal reserved marker from host-authored text without replaying its opening delimiter. */
export function escapeToolText(text: string): string {
  return text.replace(/<(?=\s*(?:\/\s*)?[|｜][|｜\s]*DSML\s*(?:[|｜]|$))/gu, '‹');
}
