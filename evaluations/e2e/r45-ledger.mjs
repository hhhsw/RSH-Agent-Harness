import { readFile } from 'node:fs/promises';
import { makeJournal } from './driver.mjs';

function requireValid(condition, reason) {
  if (!condition) throw Object.assign(new Error(reason), { code: reason });
}

export const r45Check = requireValid;

export async function strictRows(path) {
  try {
    const raw = await readFile(path, 'utf8');
    requireValid(raw.length === 0 || raw.endsWith('\n'), 'INCOMPLETE_R45_JOURNAL');
    return raw ? raw.slice(0, -1).split('\n').map(line => JSON.parse(line)) : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const money = amount => Number.isSafeInteger(amount) && amount >= 0;

export async function openR45Ledger(path, jobs, cap) {
  requireValid(money(cap) && cap > 0, 'INVALID_R45_CAP');
  const planned = new Map(jobs.map(job => [job.id, job]));
  const records = new Map();
  const journal = makeJournal(path);
  let spent = 0;
  let reserved = 0;
  let pending = 0;

  function validate(row) {
    requireValid(row && typeof row === 'object' && !Array.isArray(row) &&
      Object.keys(row).every(key => ['type', 'id', 'amount', 'violation', 'reconciliation'].includes(key)),
    'INVALID_R45_LEDGER_EVENT');
    const { type, id, amount, violation, reconciliation } = row;
    const existing = records.get(id);
    const [jobId, phase, round, extra] = String(id).split(':');
    const job = planned.get(jobId);
    requireValid(job && extra === undefined && /^(?:0|[1-9][0-9]*)$/u.test(phase) && Number(phase) < job.phases &&
      /^[1-9][0-9]*$/u.test(round) && Number(round) <= 20 && money(amount) && typeof id === 'string',
    'INVALID_R45_LEDGER_ID');
    if (type === 'reserve') {
      requireValid(!existing && amount > 0 && violation === undefined && reconciliation === undefined,
        'DUPLICATE_OR_INVALID_R45_RESERVE');
      requireValid(Number.isSafeInteger(spent + reserved + amount) && spent + reserved + amount <= cap,
        'SPEND_LIMIT');
    } else if (type === 'dispatch') {
      requireValid(existing && !existing.dispatched && existing.settlement === undefined && amount === existing.reserve &&
        violation === undefined && reconciliation === undefined, 'INVALID_R45_DISPATCH');
    } else if (type === 'settle') {
      requireValid(existing && existing.settlement === undefined && amount <= existing.reserve && violation === undefined &&
        (reconciliation === undefined || reconciliation === 'trace-response' ||
          (reconciliation === 'conservative-reservation' && amount === existing.reserve)), 'INVALID_R45_SETTLEMENT');
    } else requireValid(false, 'INVALID_R45_LEDGER_EVENT');
    return { jobId, phase: Number(phase), round: Number(round), existing };
  }

  function apply(row, { jobId, phase, round, existing }) {
    const { type, id, amount, reconciliation } = row;
    if (type === 'reserve') {
      records.set(id, { jobId, phase, round, reserve: amount, dispatched: false });
      reserved += amount;
      pending++;
    } else if (type === 'dispatch') existing.dispatched = true;
    else {
      existing.settlement = amount;
      if (reconciliation) existing.reconciliation = reconciliation;
      reserved -= existing.reserve;
      spent += amount;
      pending--;
    }
  }

  for (const row of await strictRows(path)) apply(row, validate(row));
  let queue = Promise.resolve();
  let failed = false;
  function append(row) {
    const next = queue.then(async () => {
      requireValid(!failed, 'BUDGET_JOURNAL_FAILED');
      const checked = validate(row);
      try { await journal.append(row); }
      catch {
        failed = true;
        requireValid(false, 'BUDGET_JOURNAL_FAILED');
      }
      apply(row, checked);
    });
    queue = next.catch(() => {});
    return next;
  }

  return {
    records,
    reserve: (id, amount) => append({ type: 'reserve', id, amount }),
    dispatch: id => append({ type: 'dispatch', id, amount: records.get(id)?.reserve }),
    settle: (id, amount, violation = false) => append({ type: 'settle', id, amount, ...(violation ? { violation } : {}) }),
    reconcile: (id, amount, reconciliation) => append({ type: 'settle', id, amount, reconciliation }),
    snapshot: () => ({ cap, spent, reserved, pending,
      dispatches: [...records.values()].filter(record => record.dispatched).length }),
  };
}
