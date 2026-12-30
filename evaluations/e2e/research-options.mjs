import { isDeepStrictEqual } from 'node:util';
import { ExperimentError } from './provider.mjs';

const choices = Object.freeze({
  unifiedContract: [true, false],
  correction: [true, false],
  versionComparison: [true, false],
  checkpointRecovery: [true, false],
  contextProjection: [false, 'versioned'],
  adaptiveExecution: [false, true],
  memoryValue: [false, 'direct', 'reference', 'on-demand', 'auto'],
});
const optionalChoices = Object.freeze({
  citationCorrection: [true, false],
  earlyProgramHint: [false, true],
  repairDeliveryPlan: [false, true],
  extractionValidation: [false, true, 'retry'],
  memoryRetention: [false, true],
  independentMemoryEvidence: [false, true],
  memoryEvidence: [false, true, 'on-demand', 'precise', 'coverage'],
  skipTerminalMemoryExtraction: [false, true],
  memoryRetentionPrompt: [false, true],
});
const allChoices = Object.freeze({ ...choices, ...optionalChoices });

export function effectiveResearchOptions(protocol, options) {
  if (options !== undefined && (protocol !== 5 || options === null || typeof options !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(options)))) {
    throw new ExperimentError('INVALID_RESEARCH_OPTIONS');
  }
  for (const key of Reflect.ownKeys(options ?? {})) {
    if (!Object.hasOwn(allChoices, key) || !allChoices[key].includes(options[key])) {
      throw new ExperimentError('INVALID_RESEARCH_OPTIONS');
    }
  }
  if (protocol !== 5) return undefined;
  return Object.fromEntries(Object.entries(allChoices).flatMap(([key, [defaultValue]]) => {
    const value = options?.[key] ?? defaultValue;
    return Object.hasOwn(optionalChoices, key) && value === defaultValue ? [] : [[key, value]];
  }));
}

export function researchOptionChanges(options) {
  return Object.entries(effectiveResearchOptions(5, options))
    .filter(([key, value]) => value !== allChoices[key][0]).map(([key]) => key);
}

export function parseResearchOption(argument) {
  const [key, value, extra] = argument.split('=');
  if (value === undefined || extra !== undefined) throw new ExperimentError('INVALID_RESEARCH_OPTIONS');
  return { [key]: value === 'true' ? true : value === 'false' ? false : value };
}

export function lockedResearchOptions(manifest, supplied, jobs) {
  const protocol = manifest?.version;
  const embedded = manifest?.researchOptions;
  const provenance = manifest?.protocol?.researchOptions;
  const options = effectiveResearchOptions(protocol, supplied ?? embedded ?? provenance);
  for (const source of [supplied, embedded, provenance]) {
    if (source !== undefined && !isDeepStrictEqual(effectiveResearchOptions(protocol, source), options)) {
      throw new ExperimentError('RUN_MANIFEST_CHANGED');
    }
  }
  if (options) {
    const changes = researchOptionChanges(options);
    if (changes.length > 1 || changes.length && jobs.some(job => job.ablation)) {
      throw new ExperimentError('COUPLED_RESEARCH_OPTIONS');
    }
  }
  return options;
}
