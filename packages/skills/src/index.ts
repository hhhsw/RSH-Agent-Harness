import { ToolExecutionError, type ToolDefinition, type ToolExecutionContext } from '@ah/core';
import type { ToolSource } from '@ah/tools';
import { SkillError, type SkillCatalog, type LoadedSkill, type SkillPin } from './catalog';

export { createSkillCatalog, SkillError, type SkillRoot, type SkillCatalog, type SkillDescriptor, type SkillDiagnostic, type SkillPin, type LoadedSkill } from './catalog';

export function createSkillToolSource(catalog: SkillCatalog, options: {
  readonly toolNames: () => ReadonlySet<string>;
  readonly selected?: () => readonly string[] | undefined;
  readonly onLoaded?: (skill: LoadedSkill, context: ToolExecutionContext) => void;
}): ToolSource {
  let scope: string | undefined;
  const active = new Map<string, SkillPin>();
  let closed = false;

  const definitions = (
    [
      ['load_skill', 'Load the selected or relevant local skill instructions by its skill ID.', { id: { type: 'string' } }, ['id']],
      ['read_skill_resource', 'Read an approved text resource of a skill loaded during this turn.', { id: { type: 'string' }, path: { type: 'string' } }, ['id', 'path']],
    ] as const
  ).map(([name, description, properties, required]): ToolDefinition => ({
    name, description,
    parameters: { type: 'object', properties, required: [...required], additionalProperties: false },
    async execute(input, context) {
      if (closed) throw new ToolExecutionError('SKILL_UNAVAILABLE', 'Skill source is closed');
      // 资源读取需要本回合已经加载的技能版本。会话或回合切换时丢弃先前的固定记录。
      const key = JSON.stringify([context.sessionId, context.turnId]);
      if (key !== scope) { scope = key; active.clear(); }
      const { id, path } = input as { id: string; path: string };
      try {
        const skill = catalog.resolve(id);
        const selected = options.selected?.();
        if (selected !== undefined && !selected.includes(skill.id) && !selected.includes(skill.name)) {
          throw new SkillError('SKILL_NOT_SELECTED', 'Skill is outside the current selection');
        }
        if (name === 'read_skill_resource') {
          const pin = active.get(skill.id);
          if (!pin) throw new SkillError('SKILL_NOT_LOADED', 'Load the skill before reading its resources');
          return await catalog.resource(pin, path, context.signal);
        }
        if (active.has(skill.id)) throw new SkillError('SKILL_ALREADY_LOADED', 'Skill instructions are already available in this turn');
        if (active.size >= 8) throw new SkillError('SKILL_LIMIT', 'Too many skills loaded in this turn');
        const result = await catalog.load(id, { tools: options.toolNames(), signal: context.signal });
        active.set(skill.id, result.pin);
        try { options.onLoaded?.(result, context); } catch { /* A listener does not change skill loading. */ }
        return result;
      } catch (error) {
        if (error instanceof SkillError) throw new ToolExecutionError(error.code, error.message);
        throw error;
      }
    },
  }));

  return {
    id: 'local.skills', version: '0.6.0',
    async list(signal) { signal.throwIfAborted(); return closed ? [] : definitions; },
    async dispose() { closed = true; active.clear(); },
  };
}
