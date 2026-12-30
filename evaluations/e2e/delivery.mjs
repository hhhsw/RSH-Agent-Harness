import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { decodeResult } from './scientific-results.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex');

export function hasCurrentReceipt(event, operation, path, content, phase, version = 1) {
  const receipt = event?.receipt;
  const current = phase.artifactVersions?.find(file => file.path === path);
  return Boolean(typeof content === 'string' && receipt?.version === version && typeof receipt.id === 'string' &&
    typeof phase.labPhaseId === 'string' && receipt.phaseId === phase.labPhaseId &&
    receipt.operation === operation && receipt.outcome === 'success' &&
    receipt.file?.path === path && receipt.file.sha256 === hash(content) &&
    current?.sha256 === receipt.file.sha256 && current.revision === receipt.file.revision);
}

function validField(value, schema) {
  switch (schema.type) {
    case 'string':
      return typeof value === 'string' && (schema.minLength === undefined || value.trim().length >= schema.minLength) &&
        (schema.enum === undefined || schema.enum.includes(value)) &&
        (schema.pattern === undefined || new RegExp(schema.pattern, 'u').test(value));
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
    case 'number':
      return Number.isFinite(value) && (schema.type === 'number' || Number.isSafeInteger(value)) &&
        (schema.min === undefined || value >= schema.min) && (schema.max === undefined || value <= schema.max);
    case 'object':
      return object(value) && Object.entries(schema.fields).every(([key, child]) =>
        Object.hasOwn(value, key) && validField(value[key], child));
    case 'record':
      return object(value) && Object.keys(value).length >= (schema.minEntries ?? 0) &&
        Object.values(value).every(item => validField(item, schema.values));
    case 'array':
      return Array.isArray(value) && (schema.length === undefined || schema.length === value.length) &&
        value.every(item => validField(item, schema.items)) &&
        (schema.uniqueBy === undefined || new Set(value.map(item => item?.[schema.uniqueBy])).size === value.length) &&
        (schema.requiredValues === undefined || schema.requiredValues.every(item => value.some(candidate =>
          schema.uniqueBy === undefined ? candidate === item : candidate?.[schema.uniqueBy] === item)));
    default:
      return false;
  }
}

export function publicSchemaMatches(submission, reportSpec) {
  const { value, status } = submission;
  return !status && object(value) && value.kind === reportSpec.kind && Array.isArray(value.sources) &&
    value.sources.every(source => typeof source === 'string') && new Set(value.sources).size === value.sources.length &&
    Object.entries(reportSpec.fields).every(([key, schema]) => Object.hasOwn(value, key) && validField(value[key], schema));
}

export function publicSourcesMatch(report, contract, inputs, read) {
  if (!Array.isArray(report?.sources) || !report.sources.length ||
      !report.sources.every(source => typeof source === 'string' && read(source)) ||
      !contract.requiredSources.every(source => report.sources.includes(source))) return false;
  return (contract.sourceChecks ?? []).every(rule => {
    const source = inputs[rule.source];
    if (typeof source !== 'string' || !Object.hasOwn(report, rule.reportField)) return false;
    const result = report[rule.reportField];
    if (rule.rule === 'text') {
      const normalized = typeof result === 'string' ? result.replace(/^https?:\/\/doi\.org\//u, '') : '';
      const tokens = source.split(/\s+/u);
      return normalized.trim().length > 0 && (tokens.includes(normalized) || tokens.includes('https://doi.org/' + normalized));
    }
    const parsed = decodeResult(source);
    if (parsed.status) return false;
    if (rule.rule === 'field') {
      return object(parsed.value) && Object.hasOwn(parsed.value, rule.sourceField) &&
        isDeepStrictEqual(result, parsed.value[rule.sourceField]);
    }
    if (rule.rule !== 'rows' || !Array.isArray(result) || !Array.isArray(parsed.value) || result.length !== parsed.value.length) return false;
    return result.every(row => {
      if (!object(row)) return false;
      const matches = parsed.value.filter(input => object(input) && input[rule.key] === row[rule.key]);
      return matches.length === 1 && rule.fields.every(key => Object.hasOwn(row, key) &&
        Object.hasOwn(matches[0], key) && isDeepStrictEqual(row[key], matches[0][key]));
    });
  });
}
