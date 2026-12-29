import { HarnessError } from './errors';

// 描述角色的执行上限；单次回合的预算还可在循环入口进一步收紧。
export interface ExecutionPolicy {
  maxTurns: number;
  maxToolCalls?: number;
  deadlineMs?: number;
}

export interface AgentProfile {
  key: string;
  version: number;
  rolePrompt: string;
  model: string;
  tools: readonly string[];
  executionPolicy: ExecutionPolicy;
}

export type AgentLocation = 'conversation' | 'delegation';

export interface AgentBlueprint {
  profile: AgentProfile;
  location: AgentLocation;
  principal: string;
  scopeId: string;
  sessionId: string;
}

type Source = Record<string, unknown>;

function readRecord(value: unknown, path: string, issues: string[]): Source | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    issues.push(`${path} must be an object`);
    return undefined;
  }
  return value as Source;
}

function readString(source: Source, name: string, path: string, issues: string[]): string {
  const value = source[name];
  if (typeof value !== 'string' || value.length === 0) {
    issues.push(`${path} must be a non-empty string`);
    return '';
  }
  return value;
}

function readPositiveInteger(source: Source, name: string, path: string, issues: string[]): number {
  const value = source[name];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    issues.push(`${path} must be a positive integer`);
    return 0;
  }
  return value;
}

function readOptionalPositiveInteger(source: Source, name: string, path: string, issues: string[]): number | undefined {
  if (source[name] === undefined) return undefined;
  return readPositiveInteger(source, name, path, issues);
}

function readTools(source: Source, path: string, issues: string[]): string[] {
  const value = source.tools;
  if (!Array.isArray(value)) {
    issues.push(`${path} must be an array of tool names`);
    return [];
  }
  const tools: string[] = [];
  const seen = new Set<string>();
  value.forEach((tool, index) => {
    if (typeof tool !== 'string' || tool.length === 0) {
      issues.push(`${path}[${index}] must be a non-empty string`);
      return;
    }
    if (seen.has(tool)) {
      issues.push(`${path} contains duplicate tool "${tool}"`);
      return;
    }
    seen.add(tool);
    tools.push(tool);
  });
  return tools;
}

function readProfile(input: unknown, issues: string[]): AgentProfile {
  const profile = readRecord(input, 'profile', issues) ?? {};
  const policy = readRecord(profile.executionPolicy, 'profile.executionPolicy', issues) ?? {};
  return {
    key: readString(profile, 'key', 'profile.key', issues),
    version: readPositiveInteger(profile, 'version', 'profile.version', issues),
    rolePrompt: readString(profile, 'rolePrompt', 'profile.rolePrompt', issues),
    model: readString(profile, 'model', 'profile.model', issues),
    tools: readTools(profile, 'profile.tools', issues),
    executionPolicy: {
      maxTurns: readPositiveInteger(policy, 'maxTurns', 'profile.executionPolicy.maxTurns', issues),
      maxToolCalls: readOptionalPositiveInteger(policy, 'maxToolCalls', 'profile.executionPolicy.maxToolCalls', issues),
      deadlineMs: readOptionalPositiveInteger(policy, 'deadlineMs', 'profile.executionPolicy.deadlineMs', issues),
    },
  };
}

const BUDGET_FIELDS = ['maxTurns', 'maxToolCalls', 'deadlineMs'] as const;

export function parseBudgetOverrides(input: unknown): Partial<ExecutionPolicy> | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError('turn budget must be an object');
  }
  const budget: Partial<ExecutionPolicy> = {};
  for (const field of BUDGET_FIELDS) {
    const value = (input as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      throw new TypeError(`turn budget ${field} must be a positive integer`);
    }
    budget[field] = value;
  }
  return budget;
}

export function parseProfile(input: unknown): AgentProfile {
  const issues: string[] = [];
  const profile = readProfile(input, issues);
  if (issues.length > 0) {
    throw new HarnessError('INVALID_PROFILE', `invalid agent profile: ${issues.join('; ')}`);
  }
  return profile;
}

export function parseBlueprint(input: unknown): AgentBlueprint {
  const blueprint = readRecord(input, 'blueprint', []);
  if (!blueprint) {
    throw new HarnessError('INVALID_BLUEPRINT', 'invalid agent blueprint: blueprint must be an object');
  }
  const issues: string[] = [];
  const profile = readProfile(blueprint.profile, issues);
  const location = blueprint.location;
  if (location !== 'conversation' && location !== 'delegation') {
    issues.push('location must be "conversation" or "delegation"');
  }
  const principal = readString(blueprint, 'principal', 'principal', issues);
  const scopeId = readString(blueprint, 'scopeId', 'scopeId', issues);
  const sessionId = readString(blueprint, 'sessionId', 'sessionId', issues);
  if (issues.length > 0) {
    throw new HarnessError('INVALID_BLUEPRINT', `invalid agent blueprint: ${issues.join('; ')}`);
  }
  return { profile, location: location as AgentLocation, principal, scopeId, sessionId };
}
