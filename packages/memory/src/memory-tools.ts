import type { ToolDefinition } from '@ah/core';
import type { MemoryChange, ScopedMemory } from './provider';

/**
 * Generic long-term memory tools. The model proposes a change; the host
 * decides admission (governance) and supplies the write transaction, so
 * the tools never touch storage on their own.
 */
export interface MemoryToolsOptions {
  memory: ScopedMemory;
  /** Host-supplied transaction carrying execution ownership and the lease predicate. */
  transact: Parameters<ScopedMemory['change']>[0];
  operation: string;
  source: string;
  /** Caps how many entries are shown to the model. */
  maxEntries?: number;
  /** Restrict the visible entries to these categories/keys; default shows all. */
  visibleEntries?: (document: { version: number; entries: { key: string; text: string; source: string }[] }) => Promise<{ key: string; text: string; source: string }[]>;
  hooks?: {
    afterRead?: (version: number) => void;
    afterWrite?: (receipt: unknown) => void;
  };
}

export function memoryTools(options: MemoryToolsOptions): ToolDefinition[] {
  let observedVersion: number | undefined;
  const maxEntries = options.maxEntries ?? 32;
  return [
    {
      name: 'memory_read',
      description: 'Read the existing long-term memory entries and their version. Read before writing.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      async execute() {
        const document = await options.memory.read();
        observedVersion = document.version;
        options.hooks?.afterRead?.(document.version);
        const entries = options.visibleEntries
          ? await options.visibleEntries(document)
          : document.entries.slice(0, maxEntries);
        return { version: document.version, entries };
      },
    },
    {
      name: 'memory_write',
      description: 'Upsert one memory entry, or omit text to delete the key. Requires the version from memory_read; on conflict read again.',
      parameters: {
        type: 'object',
        required: ['expectedVersion', 'key'],
        additionalProperties: false,
        properties: {
          expectedVersion: { type: 'integer' },
          key: { type: 'string' },
          text: { type: 'string' },
        },
      },
      async execute(args) {
        const change = args as MemoryChange;
        if (observedVersion === undefined || observedVersion !== change.expectedVersion) {
          throw new Error('read memory before writing');
        }
        const receipt = await options.memory.change(options.transact, options.operation, options.source, change);
        options.hooks?.afterWrite?.(receipt);
        return { ...receipt, committed: true };
      },
    },
  ];
}
