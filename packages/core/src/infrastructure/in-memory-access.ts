import type { ScopeAccessInput, ScopeAccessPort } from '../domain/ports';

function keyOf(input: ScopeAccessInput): string {
  return JSON.stringify([input.principal, input.scopeId, input.sessionId]);
}

export function createInMemoryAccess(grants: readonly ScopeAccessInput[]): ScopeAccessPort {
  const allowed = new Set(grants.map(keyOf));
  return {
    async assertAccess(input) {
      if (!allowed.has(keyOf(input))) {
        throw new Error('scope access is not allowed');
      }
    },
  };
}
