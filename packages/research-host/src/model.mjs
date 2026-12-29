import { createModelRegistry } from '@ah/ai';
import { ModelRequestError } from '@ah/core';
import { demoExtractionModel, demoModel } from './demo-model.mjs';
import { ResearchHostError } from './storage.mjs';

function credentialRedaction(credential) {
  // Local compatible servers often require a short placeholder. Match it as a whole token.
  const literal = Array.from(credential, char => '\\u{' + char.codePointAt(0).toString(16) + '}').join('');
  const shortToken = credential.length < 8
    ? new RegExp('(?<![\\p{L}\\p{N}_])' + literal + '(?![\\p{L}\\p{N}_])', 'u')
    : undefined;
  const contains = text => shortToken ? shortToken.test(text) : text.includes(credential);
  const replace = text => text?.replaceAll(shortToken ? new RegExp(shortToken.source, 'gu') : credential, '[凭据已隐藏]');
  function containsStructured(value) {
    if (typeof value === 'string') return contains(value);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, item]) => contains(key) || containsStructured(item));
  }
  return { contains, replace, containsStructured };
}

// 在线模式共用同一模型提供方。回答正文可以脱敏，结构化工具调用与提取结果需要整份拦截。
export function researchModels(mode, env) {
  if (mode === 'demo') return { main: demoModel, extraction: demoExtractionModel };
  if (mode !== 'model') throw new ResearchHostError('INVALID_MODE', '模型模式须为 demo 或 model。');
  const { AH_LLM_MODEL, AH_LLM_BASE_URL, AH_LLM_API_KEY } = env;
  if (![AH_LLM_MODEL, AH_LLM_BASE_URL, AH_LLM_API_KEY].every(value => value?.trim())) {
    throw new ResearchHostError('INVALID_MODEL_CONFIG', '实际模型需要 AH_LLM_MODEL、AH_LLM_BASE_URL 和 AH_LLM_API_KEY。');
  }

  const credential = AH_LLM_API_KEY.trim();
  const redaction = credentialRedaction(credential);
  let provider;
  try {
    const registry = createModelRegistry({
      defaultModelId: AH_LLM_MODEL, baseUrl: AH_LLM_BASE_URL, apiKey: credential, streaming: false,
    });
    provider = registry.resolve(registry.defaultModelId);
  } catch {
    throw new ResearchHostError('INVALID_MODEL_CONFIG', '请检查模型 ID 和不含凭据或片段的 HTTP(S) 地址。');
  }

  function rejectCredential() {
    throw new ModelRequestError('PROTOCOL', 'Model returned credentials in structured content');
  }

  return {
    main: {
      async complete(request) {
        const output = await provider.complete(request);
        // Tool identifiers and arguments must never be rewritten into different actions.
        if (output.calls?.some(call => redaction.contains(call.callId) || redaction.contains(call.name) ||
          redaction.containsStructured(call.arguments))) rejectCredential();
        return { ...output, text: redaction.replace(output.text) };
      },
    },
    extraction: {
      async complete(request) {
        const output = await provider.complete(request);
        if (output.text && redaction.contains(output.text)) rejectCredential();
        if (output.text) {
          let candidate;
          try { candidate = JSON.parse(output.text); } catch { /* System B validates the response schema. */ }
          if (redaction.containsStructured(candidate)) rejectCredential();
        }
        return output;
      },
    },
  };
}
