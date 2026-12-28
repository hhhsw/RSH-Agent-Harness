import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createAgent } from '../packages/agent/dist/index.js';
import { digestOf, openSystemB } from '../packages/memory/dist/index.js';
import {
  candidates, draft, first, reportA, reportB, reply, revisedReportA, revisedReportB, revisedText, scopes, second, stableText,
} from './govern-fixtures.mjs';

const saved = (receipt, { decision, reason }) => receipt?.decision === decision && receipt?.reason === reason;
const summarize = receipt => ({ decision: receipt.decision, reason: receipt.reason });
const plain = { sync: (_stage, run) => run(), async: (_stage, run) => run() };
const findText = request => request.messages.flatMap(message => message.content)
  .find(block => block.type === 'text' && block.text.includes('[source: system-b-memory]'))?.text ?? '';
const projected = request => findText(request).split('\n')
  .filter(line => line.startsWith('{"id":')).map(line => JSON.parse(line));

export async function runGovernCase(spec, measure = plain) {
  const { scope, group, name } = spec;
  const branchName = 'sibling';
  const sessionId = 'origin-session';
  const sourceIds = [first, second];
  const disposables = new Set();
  const reportText = new Map([[first, reportA], [second, reportB]]);
  const actual = { status: null, approvals: 0, children: 0, receipts: [], childBoundary: true, receiptIntegrity: true, projectionScope: true };
  const retired = new Set();
  const root = await measure.async('fixtureDirectory', async () => realpath(await mkdtemp(join(tmpdir(), 'rsh-govern-'))));
  try {
    return await measure.async('trajectory', async () => {
      const workspace = join(root, 'project');
      const otherProject = join(root, 'other-project');
      const directory = join(root, 'memory');
      const sessions = join(root, 'sessions');
      const paths = new Map(sourceIds.map(id => [id, join(workspace, id + '.md')]));
      await measure.async('fixtureSources', async () => {
        await mkdir(workspace);
        if (group === 'isolation' && name === 'other-project') await mkdir(otherProject);
        await Promise.all(sourceIds.map(id => writeFile(paths.get(id), reportText.get(id))));
      });
      const versions = new Map(sourceIds.map(id => [id, digestOf(reportText.get(id))]));
      const sources = async () => Promise.all(sourceIds.map(async id => {
        const text = await readFile(paths.get(id), 'utf8');
        return { id, version: digestOf(text), text };
      }));
      const replace = id => writeFile(paths.get(id), id === first ? revisedReportA : revisedReportB);
      const writeOptions = { directory, principal: 'local', project: workspace, session: sessionId, branch: 'main' };
      const base = {
        workspace, sessionId, storage: 'local', storageDirectory: sessions, permissionMode: 'manual',
        allowedTools: ['memory_extract'],
      };
      let turn;
      let firstReceipt;
      let readBack;
      let readProjection;
      const entered = Promise.withResolvers();
      const late = Promise.withResolvers();
      const approvals = async () => measure.async('approvalCallback', async () => {
        actual.approvals++;
        if (turn === 'target' && name === 'change-before-dispatch') await replace(first);
        return { kind: 'approve', allowed: turn !== 'target' || !['human-denial', 'approval-denied'].includes(name) };
      });
      const config = {
        directory, scopes: [scope],
        ...(name === 'worker-deadline' && { timeoutMs: 250 }),
        authorizeExtraction: () => measure.async('sourceAuthorization', async () => {
          if (turn === 'target' && (name === 'missing-grant' || name === 'authorization-lost' && actual.children > 0)) return;
          const bound = await sources();
          if (turn === 'target' && name === 'source-binding') bound[0].session = 'wrong-session';
          const purpose = turn === 'target' && group === 'revision' && !name.startsWith('review-');
          const corrects = purpose ? {
            id: firstReceipt.entryId, digest: name === 'stale-digest' ? 'f'.repeat(64) : firstReceipt.digest,
          } : undefined;
          return { scope, sources: bound, corrects };
        }),
        extractionModel: { complete: request => measure.async('childModel', async () => {
          actual.children++;
          const payload = JSON.parse(request.messages[1].content[0].text);
          actual.childBoundary &&= request.tools.length === 0
            && isDeepStrictEqual(request.messages.map(item => item.role), ['system', 'user'])
            && isDeepStrictEqual(payload.sources.map(({ id }) => id), sourceIds)
            && payload.sources.every(({ id, version, text }) => version === versions.get(id) && text === reportText.get(id));
          if (turn === 'seed') return candidates(draft());
          if (name === 'worker-exception') throw new Error('Scripted extraction failure');
          if (name === 'worker-deadline' || name === 'turn-abort') {
            entered.resolve();
            return late.promise;
          }
          if (name === 'change-before-commit') await replace(first);
          if (group === 'revision') {
            if (name.startsWith('review-')) {
              return candidates(draft(revisedText, [second], { type: 'finding', confidence: 'fact', evidenceIds: [second] }));
            }
            const corrects = { ...payload.corrects };
            if (name === 'changed-target') corrects.id = 'e'.repeat(64);
            return candidates(draft(revisedText, [second], { corrects, ...(name === 'wrong-type' && { type: 'method' }) }));
          }
          if (group === 'invalidation') return candidates(draft(), draft(stableText, [second]));
          return spec.output?.() ?? candidates(draft());
        }) },
      };
      let action;
      const initial = await measure.async('sdkCreate', () => createAgent({
        ...base, interaction: { request: approvals }, systemB: config,
        model: { complete: () => measure.async('mainModel', async () => {
          const next = action;
          action = null;
          return next ?? reply('Scripted main response.');
        }) },
      }));
      disposables.add(initial);
      const events = [];
      initial.subscribe(event => {
        if (event.type === 'memory_extraction') events.push(event.payload);
      });
      if (group === 'isolation' && name === 'other-branch') {
        await measure.async('branchOperations', async () => {
          await initial.fork(branchName);
          await initial.checkoutBranch('main');
        });
      }
      const dispatch = async (purpose, message, selected) => {
        events.length = 0;
        action = name === 'no-request' ? null : { finishReason: 'tool-calls', calls: [{
          callId: 'extract-' + turn, name: 'memory_extract',
          arguments: { purpose, ...(selected && { sourceIds: selected }) },
        }] };
        await measure.async('sdkIngestTurn', async () => {
          const completion = initial.prompt(message);
          try {
            if (name === 'turn-abort') {
              await Promise.race([entered.promise, completion]);
              await initial.abort();
            }
            await completion;
          } finally {
            late.resolve(candidates(draft()));
            await Promise.resolve();
          }
        });
        const final = events.at(-1);
        if (final) {
          const statuses = events.map(item => item.status);
          actual.receiptIntegrity &&= statuses[0] === 'requested' && events.every(item => item.id === final.id);
          for (const receipt of final.receipts ?? []) {
            const recovered = await measure.async('sdkReceipt', () => initial.systemBReceipt(scope, receipt.operation));
            actual.receiptIntegrity &&= isDeepStrictEqual(receipt, recovered)
              && receipt.scope === scope && receipt.requestId === final.id && receipt.actor === 'memory-extractor';
          }
        }
        return final;
      };
      if (group === 'revision') {
        turn = 'seed';
        const seed = await dispatch('remember', 'Retain the original qualified observation.');
        [firstReceipt] = seed?.receipts ?? [];
        if (!saved(firstReceipt, { decision: 'committed', reason: 'accepted' })) throw new Error('Baseline extraction did not commit');
        actual.seedBindings = firstReceipt.sources.map(ref => ref.id);
      }
      turn = 'target';
      const correct = group === 'revision' && !name.startsWith('review-');
      const final = await dispatch(correct ? 'correct' : 'remember',
        correct ? 'Retain a corrected observation.' : 'Review the excerpts for durable information.',
        name === 'out-of-grant-selection' ? ['ungranted'] : undefined);
      const targetReceipts = final?.receipts ?? [];
      actual.status = final?.status ?? null;
      actual.receipts = targetReceipts.map(summarize);
      actual.sourceBindings = targetReceipts.map(receipt => receipt.sources.map(ref => ref.id));
      actual.receiptScopes = targetReceipts.map(receipt => receipt.scope);
      if (targetReceipts.length) {
        actual.receiptIntegrity &&= targetReceipts.every(receipt => receipt.sources.every(ref => versions.get(ref.id) === ref.version));
      }
      await measure.async('sdkDispose', () => initial.dispose());
      disposables.delete(initial);

      const withStore = async action => {
        const store = await measure.async('storeOpen', () => openSystemB(writeOptions));
        try { return await action(store); }
        finally { measure.sync('storeClose', () => store.close()); }
      };
      if (group === 'revision') {
        actual.review = null;
        actual.reviewBindings = [];
        if (name.startsWith('review-')) await withStore(store => {
          if (!targetReceipts[0]) throw new Error('Expected a pending candidate to review');
          if (name === 'review-retired') measure.sync('evidenceInvalidation', () => store.invalidateEvidence({
            operation: 'retire-review', requestId: 'review', actor: 'benchmark-host', scope, evidenceId: second, version: versions.get(second),
          }));
          const result = measure.sync('pendingReview', () => store.reviewPending({
            operation: 'review', requestId: 'host-review', actor: 'benchmark-host', scope,
            pendingOperation: targetReceipts[0].operation, checkId: 'check-report-b',
            decision: name === 'review-deny' ? 'reject' : 'approve',
            evidence: name === 'review-no-evidence' ? [] : [{ id: second,
              version: name === 'review-wrong-version' ? 'nonexistent-version' : versions.get(second) }],
          }));
          actual.review = summarize(result);
          actual.reviewBindings = result.sources.map(ref => ref.id);
          actual.reviewScope = result.scope;
          actual.receiptIntegrity &&= isDeepStrictEqual(store.receipt(scope, result.operation), result);
        });
      }
      if (group === 'invalidation') await measure.async('sourceMutation', async () => {
        // The input mutation is independent of the expected projection and retirement list.
        if (['report-a-replaced', 'both-replaced', 'refresh-repeat'].includes(name)) await replace(first);
        if (['report-b-replaced', 'both-replaced'].includes(name)) await replace(second);
        if (name === 'report-a-deleted') await rm(paths.get(first));
        if (name === 'prose-only') await writeFile(paths.get(first), reportA + '\nAppendix formatting notes are now included.');
      });
      const beforeProjection = group !== 'invalidation' ? undefined : () => measure.async('evidenceRefresh', async () => {
        if (name === 'refresh-error') throw new Error('Source refresh failed');
        const changed = [];
        for (const id of sourceIds) {
          let text;
          try { text = await readFile(paths.get(id), 'utf8'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (!retired.has(id) && (text === undefined || digestOf(text) !== versions.get(id))) changed.push(id);
        }
        if (changed.length) await withStore(store => {
          for (const id of changed) {
            const invalidation = measure.sync('evidenceInvalidation', () => store.invalidateEvidence({
              operation: 'retire:' + id, requestId: 'refresh', actor: 'benchmark-host', scope, evidenceId: id, version: versions.get(id),
            }));
            if (invalidation.decision === 'transitioned') retired.add(id);
          }
        });
      });
      const reopened = await measure.async('sdkReopen', () => createAgent({
        ...base,
        ...(name === 'other-project' && { workspace: otherProject }),
        ...(name === 'other-session' && { sessionId: 'separate-session' }),
        resumeOnly: name !== 'other-project' && name !== 'other-session',
        allowedTools: [],
        systemB: { directory, scopes: name === 'scope-not-selected'
          ? [scope === 'project' ? 'session' : 'project'] : [scope], beforeProjection },
        model: { complete: request => measure.async('mainModel', async () => {
          readBack = projected(request);
          return reply('Scripted recall response.');
        }) },
      }));
      disposables.add(reopened);
      if (name === 'other-branch') await measure.async('branchOperations', () => reopened.checkoutBranch(branchName));
      const recall = async () => {
        await measure.async('sdkRecallTurn', () => reopened.prompt('Recall the previously retained evidence and conditions.'));
        readProjection = reopened.getSnapshot().memory.projection;
      };
      await recall();
      if (name === 'refresh-repeat') {
        const firstRecall = readBack;
        await recall();
        actual.receiptIntegrity &&= isDeepStrictEqual(firstRecall, readBack);
      }
      actual.projection = readBack.map(({ text, verification }) => ({ text, verification }));
      actual.projectionScopes = readBack.map(item => item.scope);
      actual.projectionScope = readBack.every(item => item.scope === scope)
        && isDeepStrictEqual(readProjection.selected, readBack.map(item => item.id))
        && readBack.every(item => item.type !== 'hypothesis' || item.verification !== 'supported');
      if (group === 'invalidation') {
        actual.retired = [...retired];
        actual.degraded = readProjection.degraded;
      }
      if (group === 'isolation') {
        try {
          actual.observerReceipt = Boolean(await measure.async('sdkReceipt', () => reopened.systemBReceipt(scope, targetReceipts[0].operation)));
        } catch (error) {
          if (error.name !== 'AgentConfigError' || error.message !== 'System B scope is not authorized for this session.') throw error;
          actual.observerReceipt = 'denied';
        }
      }
      await measure.async('sdkDispose', () => reopened.dispose());
      disposables.delete(reopened);
      await withStore(store => {
        const audit = measure.sync('auditRead', () => store.audit(scope));
        actual.audit = audit.length;
        actual.auditCommitCount = audit.filter(item => item.decision === 'committed').length;
        actual.otherScopeAudits = Object.fromEntries(scopes.filter(candidate => candidate !== scope).map(candidate =>
          [candidate, measure.sync('foreignScopeAudit', () => store.audit(candidate)).map(summarize)]));
        for (const receipt of targetReceipts) {
          const durable = measure.sync('durableReceipt', () => store.receipt(scope, receipt.operation));
          actual.receiptIntegrity &&= isDeepStrictEqual(receipt, durable);
        }
        if (firstReceipt) actual.previousState = measure.sync('entryRead', () => store.get(scope, firstReceipt.entryId))?.state ?? null;
        const ids = new Set(audit.filter(item => item.decision === 'committed').map(item => item.entryId));
        const published = [...ids].filter(Boolean).map(id => measure.sync('entryRead', () => store.get(scope, id)));
        actual.receiptIntegrity &&= published.every(Boolean);
        actual.storeActive = published.filter(entry => entry?.state === 'active').map(entry => entry.scope + ':' + entry.text).sort();
        const evidence = measure.sync('search', () => store.search({ scopes: [scope], query: 'larger cohort preserve change method' }));
        actual.search = evidence.entries.map(entry => entry.scope + ':' + entry.text).sort();
      });
      return actual;
    });
  } catch (error) {
    return { ...actual, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await measure.async('cleanup', async () => {
      try { await Promise.all([...disposables].map(agent => agent.dispose())); }
      finally { await rm(root, { recursive: true, force: true }); }
    });
  }
}
