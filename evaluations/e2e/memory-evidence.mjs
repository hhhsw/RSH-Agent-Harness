import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validName } from './sandbox.mjs';

const sourceLimit = 16;
const sourceBudget = 128_000;
const hash = text => createHash('sha256').update(text).digest('hex');

function sourcePath(source) {
  const id = source.fragment?.documentId ?? source.id;
  return id.startsWith('file:') ? id.slice('file:'.length) : undefined;
}

function sourceIds(offer) {
  if (offer.kind === 'rule' || offer.kind === 'recheck' || offer.kind === 'recheck-fragment') return [offer.sourceId];
  if (offer.kind !== 'grouped-comparison' || !offer.mapping) return [];
  const { currentSourceId, historicalSourceId, policy } = offer.mapping;
  if (offer.role === 'historical') return [historicalSourceId, policy?.sourceId];
  return [currentSourceId, ...(historicalSourceId ? [historicalSourceId] : []), policy?.sourceId];
}

function recheckOffer(path) {
  return { id: 'recheck-' + hash(path).slice(0, 24), kind: 'recheck', sourceId: 'file:' + path };
}

function fragmentOffer(fragment) {
  const { documentVersion } = fragment.fragment;
  return { id: 'recheck-fragment-' + hash(JSON.stringify([fragment.id, documentVersion])).slice(0, 24),
    kind: 'recheck-fragment', sourceId: fragment.id, sourceVersion: documentVersion };
}

function offerSources(offer, lookup) {
  const sources = sourceIds(offer).map(id => lookup.get(id));
  if (offer.kind === 'recheck-fragment' && sources[0]?.fragment) {
    sources.push(lookup.get(sources[0].fragment.documentId));
  }
  return sources;
}

// The grant is supplied by the P5 host. No contract, proposal, or tool output
// gives a rule or a result mapping its authorization.
export function evidenceAuthorization(backend, precise, coverage) {
  let view;
  const setView = input => { view = { ...input, originalInputs: new Set(input.originalInputs ?? input.readOnly) }; };
  const readAllowed = () => (typeof view?.canRead === 'function' ? view.canRead() : view?.canRead) === true;
  const validSourcePath = path => !precise || backend.validSystemBSourceId('file:' + path);
  const readable = path => readAllowed() && validName(path) && view.originalInputs.has(path) && view.readOnly?.includes(path)
    && validSourcePath(path) && typeof view.files[path] === 'string';
  const coverageStage = ({ study, stage }) => view?.study === study && view?.stage === stage;
  const coverageReadable = path => readable(path) && Object.hasOwn(view.files, path);
  const publicPath = path => coverageReadable(path) && view.requiredSources?.includes(path)
    && view.prompt?.includes(JSON.stringify(path));
  const currentDocument = (source, allowed) => !source.fragment && allowed(sourcePath(source))
    && backend.systemBSourceCurrent(source, view.files[sourcePath(source)]);
  const coveragePolicy = coverage && {
    isReadable: ({ study, stage, id }) => coverageStage({ study, stage }) && coverageReadable(sourcePath({ id })),
    isPublic: ({ study, stage, source }) => coverageStage({ study, stage }) && currentDocument(source, publicPath),
    wasRead: ({ study, stage, source }) => coverageStage({ study, stage }) && currentDocument(source, coverageReadable)
      && view.wasRead?.(sourcePath(source), source.version) === true,
  };
  const grant = () => precise ? undefined : typeof view?.grant === 'function' ? view.grant() : view?.grant;
  const explicit = current => Array.isArray(current?.options) ? current.options.filter(offer => offer
    && (offer.kind === 'rule' || offer.kind === 'grouped-comparison')).slice(0, sourceLimit) : [];
  const locators = current => Array.isArray(current?.ruleFragments) ? current.ruleFragments.slice(0, sourceLimit) : [];
  const fragmentAllowed = (source, allowed) => !source.fragment || source.fragment.locator.kind === 'json-pointer'
    && source.fragment.locator.independent === true && allowed.some(rule =>
      rule?.path === sourcePath(source) && rule.pointer === source.fragment.locator.pointer);
  const trustedLocators = () => {
    const fields = typeof view?.independentJsonFields === 'function' ? view.independentJsonFields() : view?.independentJsonFields;
    return Object.entries(fields ?? {}).filter(([path]) => validSourcePath(path))
      .flatMap(([path, pointers]) => [...new Set(pointers)].map(pointer => ({ path, pointer }))).slice(0, sourceLimit);
  };

  function isCurrent({ sources, offer }) {
    if (!view || !offer || !sources.length || sources.some(source => !readable(sourcePath(source)))) return false;
    const current = grant();
    if (offer.kind === 'recheck-fragment') {
      const fragment = sources.find(source => source.fragment);
      const parent = sources.find(source => !source.fragment);
      if (!precise || sources.length !== 2 || !fragment || !parent
        || !backend.recheckFragmentLocation(offer, [fragment, parent])
        || !fragmentAllowed(fragment, trustedLocators())
        || !isDeepStrictEqual(offer, fragmentOffer(fragment))) return false;
      const text = view.files[sourcePath(parent)];
      if (parent.version !== offer.sourceVersion || !backend.systemBSourceCurrent(parent, text)) return 'version-changed';
      const rebuilt = backend.makeSystemBFragmentSource({ ...parent, text }, fragment.fragment.locator);
      return !!rebuilt && rebuilt.id === fragment.id && rebuilt.version === fragment.version
        && isDeepStrictEqual(rebuilt.fragment, fragment.fragment) || 'version-changed';
    }
    if (offer.kind === 'recheck') {
      if (sources.length !== 1 || sources[0].fragment || !isDeepStrictEqual(offer, recheckOffer(sourcePath(sources[0])))) return false;
    } else if (!explicit(current).some(option => isDeepStrictEqual(option, offer))
      || sources.some(source => !fragmentAllowed(source, locators(current)))) return false;
    if (offer.kind === 'rule' && (typeof offer.sourceVersion !== 'string' || !/^[a-f0-9]{64}$/u.test(offer.sourceVersion)
      || sources.length !== 1 || offer.sourceVersion !== (sources[0].fragment?.digest ?? sources[0].version))) return 'version-changed';
    return sources.every(source => backend.systemBSourceCurrent(source, view.files[sourcePath(source)])) || 'version-changed';
  }

  function recheckLocations(audit, published, text, budget) {
    const paths = new Map();
    const prefix = '\nRecheck these readable source locations for current evidence: ';
    for (const receipt of audit) {
      if (!['pending', 'committed', 'duplicate'].includes(receipt.decision) || published(receipt.entryId)) continue;
      if (receipt.evidenceKind === 'recheck-fragment') continue;
      for (const source of receipt.sources) {
        const path = sourcePath(source);
        if (paths.has(path) || !readable(path) || !backend.systemBSourceCurrent(source, view.files[path])) continue;
        const proposed = prefix + JSON.stringify([...paths.keys(), path]);
        if (Buffer.byteLength(text + proposed) > budget * 3) continue;
        paths.set(path, source);
        if (paths.size === sourceLimit) break;
      }
      if (paths.size === sourceLimit) break;
    }
    return { text: paths.size ? (text ? prefix : prefix.trimStart()) + JSON.stringify([...paths.keys()]) : '',
      current: () => [...paths].every(([path, source]) => readable(path) && backend.systemBSourceCurrent(source, view.files[path])) };
  }

  function issue() {
    if (!view) return;
    const current = grant();
    const purpose = current?.purpose ?? 'method';
    const authorized = structuredClone(explicit(current));
    const fragments = structuredClone(precise ? trustedLocators() : locators(current));
    const versions = new Map(Object.keys(view.files).filter(readable).map(path => [path, hash(view.files[path])]));
    return { view, purpose, authorized, fragments, versions };
  }

  function acceptsRead(ticket, path) {
    if (view !== ticket?.view || !readable(path) || !ticket.versions.has(path)) return false;
    if (ticket.purpose !== 'result') return true;
    return ticket.authorized.some(offer => offer.kind === 'grouped-comparison' && sourceIds(offer).includes('file:' + path));
  }

  function prepare(ticket, observed) {
    if (!ticket || ticket.view !== view || (grant()?.purpose ?? 'method') !== ticket.purpose) return { status: 'source-unauthorized', sources: [], options: [] };
    const { purpose, authorized, fragments, versions } = ticket;
    const current = grant();
    const selected = purpose === 'review' ? [] : authorized.filter(offer =>
      offer.kind === (purpose === 'result' ? 'grouped-comparison' : 'rule'));
    const currentReads = new Map(observed.filter(source => readable(sourcePath(source))
      && source.text === view.files[sourcePath(source)] && source.version === versions.get(sourcePath(source)))
      .map(source => [source.id, source]));
    const lookup = new Map(currentReads);
    const precisePaths = new Set();
    const revokedPaths = new Set();
    const allowedLocators = precise ? trustedLocators() : locators(current);
    for (const rule of fragments) {
      const parent = currentReads.get('file:' + rule?.path);
      if (!parent) continue;
      if (precise && !allowedLocators.some(locator => isDeepStrictEqual(locator, rule))) {
        revokedPaths.add(rule.path);
        continue;
      }
      const fragment = backend.makeSystemBFragmentSource(parent, { kind: 'json-pointer', pointer: rule.pointer, independent: true });
      if (!fragment) continue;
      if (precise) {
        const offer = fragmentOffer(fragment);
        if (!backend.recheckFragmentLocation(offer, [fragment, parent])) continue;
        selected.push(offer);
        lookup.set(fragment.id, fragment);
      } else if (fragmentAllowed(fragment, allowedLocators)) lookup.set(fragment.id, fragment);
    }
    if (purpose === 'method' || purpose === 'review') {
      for (const source of currentReads.values()) {
        const path = sourcePath(source);
        selected.push(recheckOffer(path));
      }
    }
    const options = [];
    const included = new Map();
    let consumed = 0;
    for (const offer of selected) {
      const needed = offerSources(offer, lookup);
      const path = needed[0] && sourcePath(needed[0]);
      if (offer.kind === 'recheck' && (precisePaths.has(path) || revokedPaths.has(path))) continue;
      if (!needed.length || needed.some(source => !source) || isCurrent({ sources: needed, offer }) !== true) continue;
      const inputs = new Map();
      for (const source of needed) {
        inputs.set(source.id, source);
        if (source.fragment) inputs.set(source.fragment.documentId, currentReads.get(source.fragment.documentId));
      }
      const bytes = [...inputs.values()].reduce((sum, source) => sum + (included.has(source.id) ? 0 : Buffer.byteLength(source.text)), 0);
      if (consumed + bytes > sourceBudget) continue;
      consumed += bytes;
      options.push(offer);
      if (offer.kind === 'recheck-fragment') precisePaths.add(path);
      for (const [id, source] of inputs) included.set(id, source);
      if (options.length >= sourceLimit) break;
    }
    const status = !options.length ? 'source-unauthorized' : undefined;
    return { status, purpose, options, sources: [...included.values()], current() {
      if (view !== ticket.view || (grant()?.purpose ?? 'method') !== purpose) return false;
      for (const offer of options) {
        const sources = offerSources(offer, included);
        if (precise && offer.kind === 'recheck' && fragments.some(rule => rule.path === sourcePath(sources[0])
          && !trustedLocators().some(locator => isDeepStrictEqual(locator, rule)))) return false;
        const allowed = isCurrent({ sources, offer });
        if (allowed !== true) return allowed;
        if (sources.some(source => hash(view.files[sourcePath(source)]) !== versions.get(sourcePath(source)))) return 'version-changed';
      }
      return true;
    } };
  }
  return { setView, issue, acceptsRead, prepare, isCurrent, recheckLocations, coveragePolicy,
    ...(coverage && { publicSources: () => [...new Set(view?.requiredSources ?? [])].filter(publicPath)
      .map(path => ({ id: 'file:' + path, version: hash(view.files[path]) })) }) };
}

export function coverageReminder(comparison, wasRead, text, budget) {
  const groups = [
    ['version-changed', 'Version changed. Recheck before reusing values from '],
    ['outside-prior-coverage', 'Outside the recorded prior evidence coverage. Check relevance first for '],
    ['unchanged', 'Prior evidence remains available for rechecking in '],
  ];
  const lines = [];
  for (const [status, label] of groups) {
    if (status === 'unchanged' && !lines.length) break;
    const paths = [];
    for (const source of comparison.filter(source => source.status === status)) {
      const path = sourcePath(source);
      if (wasRead?.(path, source.version)) continue;
      const line = label + JSON.stringify([...paths, path]) + '.';
      if (Buffer.byteLength([text, ...lines, line].filter(Boolean).join('\n')) <= budget * 3) paths.push(path);
    }
    if (paths.length) lines.push(label + JSON.stringify(paths) + '.');
  }
  return lines.join('\n');
}
