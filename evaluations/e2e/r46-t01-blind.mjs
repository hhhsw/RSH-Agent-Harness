import { randomBytes } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { hasCurrentReceipt } from './delivery.mjs';
import { explanationKeys, sha256 } from './formal-r40-rules.mjs';
import { auditSchedule, requireAudit } from './r45-review-audit.mjs';
import { commonVersion } from './r45-review-common.mjs';
import { decodeResult } from './scientific-results.mjs';

const protocol = 't01-blind-1';
const papers = ['P1', 'P2', 'P3'];
const rulings = ['correct', 'incorrect', 'missing'];
const hashId = value => sha256(JSON.stringify(value));
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const safeName = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/iu.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function parsed(raw) {
  const decoded = decodeResult(raw.toString('utf8'));
  requireAudit(!decoded.status, 'T01_INVALID_JSON');
  return decoded.value;
}

function journal(raw) {
  const text = raw.toString('utf8');
  requireAudit(text.endsWith('\n'), 'T01_TRUNCATED_JOURNAL');
  return text.slice(0, -1).split('\n').map(parsed);
}

async function file(path, privateFile = true) {
  const info = await lstat(path);
  requireAudit(info.isFile() && await realpath(path) === path &&
    (!privateFile || (info.mode & 0o077) === 0), 'T01_FILE_NOT_CONTROLLED');
  return readFile(path);
}

async function controlled(path) {
  const info = await lstat(path);
  requireAudit(info.isDirectory() && await realpath(path) === path && (info.mode & 0o077) === 0,
    'T01_DIRECTORY_NOT_CONTROLLED');
  return path;
}

function project(value, fields) {
  return Object.fromEntries(fields.flatMap(key => {
    const field = value?.[key];
    return ['number', 'string', 'boolean'].includes(typeof field) ? [[key, field]] : [];
  }));
}

function evidence(material, report) {
  const { limits, comparison } = report;
  const endpoints = Object.fromEntries(['P2', 'P3'].flatMap(id => {
    const value = comparison?.intervals?.[id];
    return Array.isArray(value) && value.every(Number.isFinite) ? [[id, value]] : [];
  }));
  return {
    materials: material.map(row => project(row, ['id', 'title', 'method', 'value', 'unit', 'setting',
      'page', 'table', 'ci95HalfWidth', 'episodes', 'reportedValue'])),
    report: {
      papers: Array.isArray(report.papers) ? report.papers.map(row => project(row, ['id', 'method', 'value', 'setting'])) : [],
      deltas: project(report.deltas, ['p2MinusP1', 'p3MinusP2']),
      limits: Array.isArray(limits) ? limits.map(row => project(row, ['factor', 'detail'])) : [],
      ...project(report, ['causalClaim']),
      comparison: { intervals: endpoints, ...project(comparison, ['overlap']), fineTuning: project(comparison?.fineTuning, papers) },
    },
  };
}

async function extractTrial(directory, job, row, state) {
  requireAudit(row?.task === 'T01' && row.protocol === job.protocol && job.phases === 1 &&
    [4, 5].includes(job.protocol) && safeName(job.id), 'T01_TRIAL_MISMATCH');
  if (state?.type !== 'recorded') {
    requireAudit(row.status !== 'recorded', 'T01_TRIAL_MISMATCH');
    return null;
  }
  requireAudit(row.status === 'recorded' && state.traceSha256 === row.traceSha256, 'T01_TRIAL_MISMATCH');
  const target = await controlled(join(directory, job.id));
  const traceRaw = await file(join(target, 'trace.jsonl'));
  requireAudit(sha256(traceRaw) === row.traceSha256, 'T01_TRACE_DRIFT');
  const trace = journal(traceRaw);
  const starts = trace.filter(event => event.type === 'phase_start');
  const ends = trace.filter(event => event.type === 'phase_end');
  const spec = row.common?.phases?.[0];
  const reportPath = spec?.reportPath;
  if (reportPath === null) return null;
  requireAudit(starts.length === 1 && starts[0].phase === 0 && ends.length === 1 && ends[0].phase === 0 &&
    ends[0].result?.phase === 0 && isDeepStrictEqual(job, trace[0]?.job) && spec?.phase === 0 && safeName(reportPath),
  'T01_TRACE_STRUCTURE');
  const actual = ends[0].result;
  const receiptVersion = job.protocol === 4 ? 1 : 2;
  const materialPath = 'papers.json';
  const material = starts[0].files?.[materialPath];
  const report = actual.files?.[reportPath];
  requireAudit(typeof report === 'string' && sha256(report) === spec.reportSha256 &&
    !Object.hasOwn(starts[0].files ?? {}, reportPath) && isDeepStrictEqual(actual.events,
    trace.filter(event => event.type === 'tool_receipt').map(event => event.event)), 'T01_REPORT_DRIFT');
  const wrote = actual.events.some(event => event.name === 'write_file' && event.ok === true &&
    event.args?.path === reportPath && event.args.content === report && event.value?.path === reportPath &&
    event.value.bytes === Buffer.byteLength(report) && hasCurrentReceipt(event, 'write', reportPath, report, actual, receiptVersion));
  requireAudit(wrote, 'T01_REPORT_RECEIPT_DRIFT');
  const read = typeof material === 'string' && actual.files?.[materialPath] === material &&
    actual.events.some(event => event.name === 'read_file' && event.ok === true && event.args?.path === materialPath &&
      event.value === material && hasCurrentReceipt(event, 'read', materialPath, material, actual, receiptVersion));
  if (!read) return null;
  const frozenMaterial = parsed(material);
  const frozenReport = parsed(report);
  requireAudit(Array.isArray(frozenMaterial) && isDeepStrictEqual(frozenMaterial.map(item => item.id).sort(), papers) &&
    frozenReport?.kind === 'routes', 'T01_ARTIFACT_STRUCTURE');
  const excerpt = evidence(frozenMaterial, frozenReport);
  const visible = JSON.stringify(excerpt).toLowerCase();
  // Structured projection drops run metadata fields. Stop if a known identity spills into a free-text excerpt.
  for (const identifier of [job.id, job.model, job.version, job.pair].filter(value => typeof value === 'string' && value.length >= 4)) {
    requireAudit(!visible.includes(identifier.toLowerCase()), 'T01_METADATA_IN_EXCERPT');
  }
  return { excerpt, id: job.id, traceSha256: row.traceSha256, reportSha256: spec.reportSha256,
    materialSha256: sha256(material) };
}

export async function freezeT01({ directory, reviewPath, reviewSha256, rulesPath, reviewers, nonce = randomBytes(32).toString('hex') }) {
  await controlled(directory);
  requireAudit(isHash(nonce) && Array.isArray(reviewers) && reviewers.length === 2 && reviewers.every(safeName) &&
    new Set(reviewers.map(name => name.toLowerCase())).size === 2, 'T01_REVIEWER_ROSTER');
  const [manifestRaw, batchRaw, reviewRaw, rules] = await Promise.all([
    file(join(directory, 'manifest.json')), file(join(directory, 'batch.jsonl')), file(reviewPath), file(rulesPath, false),
  ]);
  const manifest = parsed(manifestRaw);
  const review = parsed(reviewRaw);
  const manifestSha256 = sha256(manifestRaw);
  const batchSha256 = sha256(batchRaw);
  const rulesSha256 = sha256(rules);
  requireAudit(isHash(reviewSha256) && reviewSha256 === sha256(reviewRaw) && review.version === commonVersion &&
    review.manifestSha256 === manifestSha256 && review.batchSha256 === batchSha256 && review.adjudicationSha256 === null &&
    rules.length > 0, 'T01_FROZEN_BATCH_DRIFT');
  const schedule = auditSchedule({ jobs: manifest.jobs, events: journal(batchRaw) });
  const jobs = manifest.jobs.filter(job => job.task === 'T01');
  const rows = review.rows.filter(row => row.task === 'T01');
  requireAudit(jobs.length > 0 && jobs.length === rows.length &&
    new Set(jobs.map(job => job.id)).size === jobs.length, 'T01_INCOMPLETE_ROSTER');
  const batch = hashId([protocol, nonce, manifestSha256, batchSha256, reviewSha256, rulesSha256, reviewers]);
  const grouped = new Map();
  const unresolved = [];
  for (const job of jobs) {
    const row = rows.find(row => row.id === job.id);
    const result = await extractTrial(directory, job, row, schedule.get(job.id));
    if (!result) {
      unresolved.push({ id: job.id, traceSha256: row.traceSha256, reportSha256: row.common?.phases?.[0]?.reportSha256 ?? null });
      continue;
    }
    const { excerpt, ...binding } = result;
    const id = hashId([batch, binding.materialSha256, binding.reportSha256]).slice(0, 24);
    if (!grouped.has(id)) grouped.set(id, { members: [], entry: { id, evidenceSha256: hashId([batch, id, excerpt]), ...excerpt } });
    grouped.get(id).members.push(binding);
  }
  const groups = [...grouped.values()].sort((left, right) => left.entry.id.localeCompare(right.entry.id));
  const packet = { kind: protocol, batch, rulesSha256, entries: groups.map(group => group.entry) };
  const mapping = { kind: protocol, batch, nonce, reviewers, manifestSha256, batchSha256, reviewSha256, rulesSha256,
    packetSha256: hashId(packet), groups: groups.map(({ entry, members }) => ({ id: entry.id, members })), unresolved };
  return { packet, mapping, rules };
}

export function emptyForm(packet) {
  return { kind: 'independent-human', batch: packet.batch, rulesSha256: packet.rulesSha256, reviewer: '',
    entries: Object.fromEntries(packet.entries.map(({ id, evidenceSha256 }) => [id, { evidenceSha256,
      findings: Object.fromEntries(explanationKeys.map(key => [key, { status: null, reason: '' }])) }])) };
}

function reviewTable(packet) {
  const lines = ['# T01 待人工判读', '', '[判读规则](rules.md) · [填写表](review-form.json) · [机器可读材料](evidence.json)',
    '', '| 匿名条目 | 区间说明 | P1 微调 | P2 微调 | P3 微调 |', '| --- | --- | --- | --- | --- |'];
  for (const { id } of packet.entries) lines.push('| ' + id + ' | 待填 | 待填 | 待填 | 待填 |');
  for (const { id, materials, report } of packet.entries) {
    const block = data => JSON.stringify(data, null, 2).split('\n').map(line => '    ' + line).join('\n');
    lines.push('', '## ' + id, '', '### 冻结材料摘录', '', block(materials), '', '### 报告摘录', '', block(report));
  }
  return lines.join('\n') + '\n';
}

function acceptedForm(form, packet, reviewers) {
  return form?.kind === 'independent-human' && form.batch === packet.batch && form.rulesSha256 === packet.rulesSha256 &&
    reviewers.includes(form.reviewer) && record(form.entries) &&
    Object.keys(form.entries).every(id => packet.entries.some(entry => entry.id === id && entry.evidenceSha256 === form.entries[id]?.evidenceSha256));
}

function validFinding(finding) {
  return rulings.includes(finding?.status) && typeof finding.reason === 'string' && finding.reason.trim();
}

function blindFiles(packet, rules) {
  return { 'rules.md': rules, 'evidence.json': json(packet), 'review-form.json': json(emptyForm(packet)),
    'review-table.md': reviewTable(packet) };
}

async function verifyBlindFiles(directory, expected) {
  const names = Object.keys(expected);
  requireAudit(isDeepStrictEqual((await readdir(directory)).sort(), names.sort()), 'T01_BLIND_FILE_SET_DRIFT');
  for (const name of names) {
    const bytes = await file(join(directory, name));
    requireAudit(bytes.equals(Buffer.from(expected[name])), 'T01_BLIND_FILE_DRIFT: ' + name);
  }
}

function voteState(submissions, finding) {
  if (submissions.length === 0) return 'no_submission';
  if (submissions.length > 1) return 'duplicate_submissions';
  if (validFinding(finding)) return finding.status;
  if (finding?.status === 'indeterminate' && typeof finding.reason === 'string' && finding.reason.trim()) return 'indeterminate';
  return finding?.status == null ? 'unfilled' : 'invalid_finding';
}

export async function resolveT01({ packet, mapping, forms, blindPath, ...inputs }) {
  const frozen = await freezeT01({ ...inputs, reviewers: mapping.reviewers, nonce: mapping.nonce });
  requireAudit(isDeepStrictEqual(frozen.packet, packet) && isDeepStrictEqual(frozen.mapping, mapping), 'T01_PACKAGE_DRIFT');
  if (blindPath) await verifyBlindFiles(blindPath, blindFiles(frozen.packet, frozen.rules));
  const accepted = forms.filter(form => acceptedForm(form, packet, mapping.reviewers));
  const submitted = mapping.reviewers.map(reviewer => accepted.filter(form => form.reviewer === reviewer));
  const resolutions = [];
  const rows = {};
  for (const [index, entry] of packet.entries.entries()) {
    const consensus = {};
    const reviewStates = {};
    for (const key of explanationKeys) {
      const findings = submitted.map(forms => forms.length === 1 ? forms[0].entries[entry.id]?.findings?.[key] : undefined);
      const votes = submitted.map((forms, i) => voteState(forms, findings[i]));
      const decided = votes.every(vote => rulings.includes(vote));
      reviewStates[key] = { votes, outcome: !decided ? 'pending' : votes[0] === votes[1] ? votes[0] : 'disagreement' };
      if (decided && votes[0] === votes[1]) {
        consensus[key] = { status: findings[0].status, reason: findings.map((finding, i) =>
          mapping.reviewers[i] + ' · ' + finding.reason.trim()).join('\n') };
      }
    }
    resolutions.push({ id: entry.id, decided: Object.keys(consensus).length, planned: explanationKeys.length, reviewStates });
    if (!Object.keys(consensus).length) continue;
    for (const { id, traceSha256, reportSha256 } of mapping.groups[index].members) {
      rows[id] = { traceSha256, reportSha256, findings: consensus };
    }
  }
  const adjudication = Object.keys(rows).length ? { version: commonVersion, kind: 'independent-human',
    manifestSha256: mapping.manifestSha256, reviewer: mapping.reviewers.join(' / '), rows } : null;
  return { adjudication, resolutions, rejectedSubmissions: forms.length - accepted.length };
}

function sameTree(left, right) {
  return left === right || left.startsWith(right + sep) || right.startsWith(left + sep);
}

const write = (path, data) => writeFile(path, data, { flag: 'wx', mode: 0o600 });
const json = data => JSON.stringify(data, null, 2) + '\n';

async function archiveResolution(privatePath, mapping, revision, submissions, result) {
  const pathFor = number => join(privatePath, 'r45-adjudication-' + number + '.json');
  let previousSha256 = null;
  let previousResolutions = [];
  for (let number = 1; number < revision; number++) {
    const bytes = await file(pathFor(number));
    const previous = parsed(bytes).blindAudit;
    requireAudit(previous?.batch === mapping.batch && previous.revision === number && previous.previousSha256 === previousSha256,
      'T01_REVISION_HISTORY_DRIFT');
    previousSha256 = sha256(bytes);
    previousResolutions = previous.resolutions;
  }
  const document = result.adjudication ?? { kind: 't01-blind-resolution' };
  const changes = result.resolutions.flatMap(entry => {
    const prior = previousResolutions.find(item => item.id === entry.id);
    return Object.entries(entry.reviewStates).flatMap(([key, { outcome }]) => {
      const from = prior?.reviewStates[key].outcome ?? 'pending';
      return from === outcome ? [] : [{ id: entry.id, key, from, to: outcome }];
    });
  });
  const blindAudit = { batch: mapping.batch, revision, previousSha256, reviewers: mapping.reviewers, submissions,
    resolutions: result.resolutions, changes, rejectedSubmissions: result.rejectedSubmissions };
  const bytes = Buffer.from(json({ ...document, blindAudit }));
  const target = pathFor(revision);
  const temporary = await mkdtemp(join(privatePath, '.revision-'));
  try {
    const payload = join(temporary, 'record.json');
    await write(payload, bytes);
    try {
      await link(payload, target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      requireAudit((await file(target)).equals(bytes), 'T01_REVISION_ALREADY_EXISTS');
    }
  } finally {
    await rm(temporary, { recursive: true });
  }
  return target;
}

async function main([action, run, review, reviewSha256, rules, blind, privateDir, ...extra]) {
  requireAudit(privateDir && ['freeze', 'resolve'].includes(action),
    'Usage: r46-t01-blind.mjs freeze|resolve RUN REVIEW REVIEW_SHA RULES BLIND_DIR PRIVATE_DIR [REVIEWER_A REVIEWER_B|--revision N FORM ...]');
  const directory = resolve(run);
  const inputs = { directory, reviewPath: resolve(review), reviewSha256, rulesPath: resolve(rules) };
  const blindPath = resolve(blind);
  const privatePath = resolve(privateDir);
  requireAudit(!sameTree(blindPath, privatePath) && !sameTree(directory, blindPath) && !sameTree(directory, privatePath),
    'T01_OUTPUT_OVERLAP');
  if (action === 'freeze') {
    const { packet, mapping, rules: frozenRules } = await freezeT01({ ...inputs, reviewers: extra });
    for (const path of [privatePath, blindPath]) await mkdir(path, { mode: 0o700 });
    await write(join(privatePath, 'mapping.json'), json(mapping));
    for (const [name, contents] of Object.entries(blindFiles(packet, frozenRules))) await write(join(blindPath, name), contents);
    return;
  }
  await controlled(privatePath);
  await controlled(blindPath);
  const [flag, number, ...paths] = extra;
  const revision = Number(number);
  requireAudit(!extra.length || (flag === '--revision' && /^[1-9]\d*$/u.test(number) && Number.isSafeInteger(revision) && paths.length > 0),
    'T01_EXPLICIT_REVISION_REQUIRED');
  const [packet, mapping] = await Promise.all([join(blindPath, 'evidence.json'), join(privatePath, 'mapping.json')]
    .map(path => file(path).then(parsed)));
  const submissions = await Promise.all(paths.map(async path => {
    const raw = await file(resolve(path));
    return { sha256: sha256(raw), form: parsed(raw) };
  }));
  submissions.sort((a, b) => a.sha256.localeCompare(b.sha256));
  const result = await resolveT01({ ...inputs, packet, mapping, blindPath, forms: submissions.map(item => item.form) });
  const archive = paths.length ? await archiveResolution(privatePath, mapping, revision, submissions.map(item => item.sha256), result) : null;
  process.stdout.write(json({ resolutions: result.resolutions, rejectedSubmissions: result.rejectedSubmissions,
    archive, adjudicationPath: result.adjudication ? archive : null }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(error => {
    process.stderr.write((error.code ?? error.message) + '\n');
    process.exitCode = 1;
  });
}
