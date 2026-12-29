import { ToolExecutionError } from '@ah/core';
import type { TemporaryMaterial, ToolExecutionContext } from '@ah/core';
import type { ToolSource } from '@ah/tools';
import { createSkillCatalog, createSkillToolSource, SkillError } from '@ah/skills';
import type { LoadedSkill, SkillRoot } from '@ah/skills';

const MAX_LOADED_CHARS = 20_000;

// 维护会话的技能选择。加载的正文与资源在所属回合内作为临时材料注入，资源读取要求该回合已加载对应技能。
export async function createSessionSkills(
  roots: readonly SkillRoot[],
  initial: readonly string[] | undefined,
  toolNames: () => ReadonlySet<string>,
  onLoaded: (skill: LoadedSkill, context: ToolExecutionContext) => void,
  signal: AbortSignal,
) {
  const catalog = await createSkillCatalog({ roots, signal });
  let selection: readonly string[] | undefined;
  let turnId: string | undefined;
  const active = new Map<string, TemporaryMaterial>();
  const loadedIds = new Set<string>();

  const select = (references: readonly string[] | undefined) => {
    const confirmed = references?.map(reference => {
      const skill = catalog.resolve(reference);
      if (!skill.trusted) throw new SkillError('SKILL_UNTRUSTED', 'Skill source is not approved for loading');
      if (skill.requiredTools.some(tool => !toolNames().has(tool))) {
        throw new SkillError('SKILL_BLOCKED', 'A required tool is unavailable');
      }
      return skill.id;
    });
    selection = confirmed ? [...new Set(confirmed)] : undefined;
  };
  select(initial);

  function keep(id: string, text: string): void {
    const total = [...active.values()].reduce((sum, material) => sum + material.text.length, 0);
    if (total + text.length > MAX_LOADED_CHARS) {
      throw new ToolExecutionError('SKILL_CONTEXT_LIMIT', 'The loaded skill materials exceed this turn’s budget');
    }
    active.set(id, { id, text });
  }

  const base = createSkillToolSource(catalog, { toolNames, selected: () => selection });
  const source: ToolSource = {
    id: base.id,
    version: base.version,
    permission: () => 'read-only',
    async list(signal) {
      return (await base.list(signal)).map(definition => ({
        ...definition,
        async execute(input, context) {
          if (context.turnId !== turnId) throw new ToolExecutionError('SKILL_UNAVAILABLE', 'Skill turn is no longer active');
          if (definition.name === 'read_skill_resource') {
            const reference = (input as { id: string }).id;
            let id: string;
            try { id = catalog.resolve(reference).id; }
            catch (error) {
              if (error instanceof SkillError) throw new ToolExecutionError(error.code, error.message);
              throw error;
            }
            if (!loadedIds.has(id)) throw new ToolExecutionError('SKILL_NOT_LOADED', 'Load the skill before reading its resources');
          }
          const result = await definition.execute(input, context);
          context.signal.throwIfAborted();
          if (definition.name === 'load_skill') {
            const loaded = result as LoadedSkill;
            keep('skill:' + loaded.pin.id, loaded.body);
            loadedIds.add(loaded.pin.id);
            onLoaded(loaded, context);
            return { skill: loaded.skill, pin: loaded.pin, missingOptionalTools: loaded.missingOptionalTools };
          }
          const resource = result as { text: string; path: string; sha256: string };
          keep('skill-resource:' + resource.sha256, resource.text);
          return { path: resource.path, sha256: resource.sha256 };
        },
      }));
    },
    async dispose() {
      active.clear();
      loadedIds.clear();
      await base.dispose();
    },
  };

  return {
    source,
    select,
    catalog,
    get selection() { return selection === undefined ? undefined : [...selection]; },
    begin(id: string) { turnId = id; active.clear(); loadedIds.clear(); },
    end() { turnId = undefined; active.clear(); loadedIds.clear(); },
    materials(): readonly TemporaryMaterial[] {
      const selected = catalog.promptIndex(toolNames(), selection === undefined ? undefined : new Set(selection));
      return [
        ...(selected ? [{ id: 'skill-index', text: selected }] : []),
        ...active.values(),
      ];
    },
  };
}
