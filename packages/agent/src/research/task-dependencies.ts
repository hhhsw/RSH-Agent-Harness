import type { ResearchAcceptance, ResearchFileVersion } from '../tasks/research-contract-types';

export interface ResearchDependencyNode {
  readonly id: string;
  readonly kind: 'source' | 'method' | 'script' | 'execution' | 'conclusion' | 'report';
  readonly dependsOn: readonly string[];
  readonly file?: ResearchFileVersion;
  readonly receiptId?: string;
  readonly outputSha256?: string;
}

export type ResearchDependencyImpact = 'current' | 'changed' | 'missing';

export function inspectResearchDependencies(nodes: readonly ResearchDependencyNode[],
  files: readonly ResearchFileVersion[], { contentOnly = false } = {}): Readonly<Record<string, ResearchDependencyImpact>> {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const versions = new Map(files.map(file => [file.path, file]));
  const impact = new Map<string, ResearchDependencyImpact>();
  const active = new Set<string>();
  function inspect(id: string): ResearchDependencyImpact {
    const cached = impact.get(id);
    if (cached) return cached;
    const node = byId.get(id);
    if (!node || active.has(id)) return 'missing';
    active.add(id);
    const upstream = node.dependsOn.map(inspect);
    active.delete(id);
    const file = node.file && versions.get(node.file.path);
    const ownImpact = !node.file ? 'current' : !file ? 'missing'
      : file.sha256 !== node.file.sha256 || (!contentOnly && file.revision !== node.file.revision) ? 'changed' : 'current';
    const result = ownImpact === 'missing' || upstream.includes('missing') ? 'missing'
      : ownImpact === 'changed' || upstream.includes('changed') ? 'changed' : 'current';
    impact.set(id, result);
    return result;
  }
  return Object.fromEntries(nodes.map(({ id }) => [id, inspect(id)]));
}

export function researchDependencies({ artifact, execution, sources, declarations }: Pick<
  ResearchAcceptance, 'artifact' | 'execution' | 'sources' | 'declarations'>, methods: readonly string[],
executionInputs: readonly ResearchFileVersion[]): ResearchDependencyNode[] {
  const files = new Map<string, ResearchDependencyNode>();
  for (const { file, receiptId } of sources) {
    files.set(file.path, { id: 'file:' + file.path, kind: methods.includes(file.path) ? 'method' : 'source', file, receiptId, dependsOn: [] });
  }
  for (const file of executionInputs) {
    if (file.path !== execution?.file.path && !files.has(file.path)) {
      files.set(file.path, { id: 'file:' + file.path, kind: 'source', file, dependsOn: [] });
    }
  }
  const nodes = [...files.values()];
  if (execution) {
    const script = { id: 'script', kind: 'script' as const, file: execution.file, dependsOn: [] };
    nodes.push(script, { id: 'execution', kind: 'execution', receiptId: execution.receiptId,
      outputSha256: execution.stdoutSha256, dependsOn: [script.id, ...executionInputs.filter(file =>
        file.path !== execution.file.path).map(file => 'file:' + file.path)] });
  }
  for (const declaration of declarations) {
    nodes.push({ id: 'conclusion:' + declaration.field, kind: 'conclusion', dependsOn: [
      ...declaration.sources.map(({ file }) => 'file:' + file.path),
      ...(declaration.runReceiptId ? ['execution'] : []),
    ] });
  }
  if (artifact) nodes.push({ id: 'report', kind: 'report', file: artifact.file, receiptId: artifact.receiptId,
    dependsOn: [...new Set([...sources.map(({ file }) => 'file:' + file.path),
      ...declarations.map(item => 'conclusion:' + item.field)])] });
  return nodes;
}
