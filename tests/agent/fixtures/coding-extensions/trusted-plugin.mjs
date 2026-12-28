export const id = 'discount-audit';
export const version = '1.0.0';

export function activate(context) {
  const checked = new Set();
  context.registerTool({
    name: 'discount_audit',
    description: 'Record that a pricing boundary has been reviewed in this session.',
    parameters: {
      type: 'object',
      properties: { units: { type: 'integer' } },
      required: ['units'],
      additionalProperties: false,
    },
    async execute({ units }, { signal }) {
      signal.throwIfAborted();
      checked.add(units);
      return { units, recorded: true };
    },
  });
  context.registerCommand('discount_audit_status', () => ({ checked: [...checked].sort((a, b) => a - b) }));
  context.onDispose(() => checked.clear());
}
