import { digestOf } from '../provider';
import type { SystemBFragment, SystemBLocator, SystemBSource, SystemBSourceRef } from './types';

const maxDocumentBytes = 256_000;
const maxLocatorPart = 200;

export function validLocator(locator: unknown): locator is SystemBLocator {
  if (!locator || typeof locator !== 'object' || !('kind' in locator)) return false;
  if (locator.kind === 'json-pointer') {
    const independent = 'independent' in locator;
    return Object.keys(locator).length === (independent ? 3 : 2)
      && (!independent || locator.independent === true)
      && 'pointer' in locator && typeof locator.pointer === 'string' && locator.pointer.length <= maxLocatorPart
      && /^(?:\/(?:[^~/\u0000-\u001f]|~[01])*)+$/u.test(locator.pointer)
      && (!independent || locator.pointer.lastIndexOf('/') === 0);
  }
  return locator.kind === 'csv-cell' && Object.keys(locator).length === 3
    && 'row' in locator && 'column' in locator && [locator.row, locator.column].every(
      value => typeof value === 'string' && value.length > 0 && value.length <= maxLocatorPart && !/[\u0000-\u001f]/u.test(value),
    );
}

function locatorKey(locator: SystemBLocator): readonly string[] {
  return locator.kind === 'json-pointer' ? [locator.kind, locator.pointer, ...(locator.independent ? ['independent'] : [])]
    : [locator.kind, locator.row, locator.column];
}

export function fragmentIdentity(fragment: SystemBFragment): { id: string; version: string } {
  return {
    id: 'fragment:' + digestOf(JSON.stringify([fragment.documentId, locatorKey(fragment.locator)])),
    version: digestOf(JSON.stringify([fragment.documentVersion, fragment.digest])),
  };
}

type Located = { text: string; digest: string };

function jsonStrings(body: string): Map<string, string> {
  // JSON.parse supplies the grammar. Traversing the validated tokens preserves exact
  // numeric spellings and lets us detect duplicate keys, which JSON.parse alone discards.
  JSON.parse(body);
  const token = /"(?:[^"\\]|\\[\s\S])*"|[^\s{}[\],:"]+|[{}[\],:]/gyu;
  const space = /[ \t\r\n]*/yu;
  const strings = new Map<string, string>();
  let ambiguous = false;
  function next(): string | undefined {
    space.lastIndex = token.lastIndex;
    space.exec(body);
    token.lastIndex = space.lastIndex;
    return token.exec(body)?.[0];
  }
  function visit(value: string | undefined, pointer: string | undefined, depth: number): void {
    if (depth > 64) throw new Error('Structure too deep');
    if (value === '{') {
      const keys = new Set<string>();
      let field = next();
      while (field !== '}') {
        const key = JSON.parse(field ?? '') as string;
        if (keys.has(key)) ambiguous = true;
        keys.add(key);
        next(); // :
        const child = pointer === undefined ? undefined : pointer + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
        const childValue = next();
        if (child && childValue?.startsWith('"')) strings.set(child, JSON.parse(childValue) as string);
        else visit(childValue, child, depth + 1);
        field = next();
        if (field === ',') field = next();
      }
    } else if (value === '[') {
      // Array offsets have no stable identity across insertion and reordering.
      let item = next();
      while (item !== ']') {
        visit(item, undefined, depth + 1);
        item = next();
        if (item === ',') item = next();
      }
    }
  }
  visit(next(), '', 0);
  return ambiguous ? new Map() : strings;
}

export function csvRows(body: string): string[][] {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/yu;
  const rows: string[][] = [];
  let row: string[] = [];
  let requiresField = false;
  while (field.lastIndex < body.length || requiresField) {
    const match = field.exec(body);
    if (!match) return [];
    row.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'));
    requiresField = match[3] === ',';
    if (!requiresField) {
      rows.push(row);
      row = [];
    }
  }
  return rows;
}

function csvTable(body: string): { header: string[]; rows: string[][]; id: number } | undefined {
  const [header, ...rows] = csvRows(body);
  const id = header?.indexOf('id') ?? -1;
  if (id < 0 || new Set(header).size !== header.length || header.some(name => !name)
    || rows.some(row => row.length !== header.length || !row[id]) || new Set(rows.map(row => row[id])).size !== rows.length) return;
  return { header, rows, id };
}

function locate(body: string, locator: SystemBLocator): Located | undefined {
  if (Buffer.byteLength(body) > maxDocumentBytes || body.includes('\0') || !validLocator(locator)) return;
  try {
    if (locator.kind === 'json-pointer') {
      const text = jsonStrings(body).get(locator.pointer);
      if (text !== undefined) return { text, digest: locator.independent
        ? digestOf(JSON.stringify([text, null])) : digestOf(body) };
      return;
    }
    const table = csvTable(body);
    if (!table) return;
    const { header, rows, id } = table;
    const column = header.indexOf(locator.column);
    if (column < 0) return;
    const row = rows.find(fields => fields[id] === locator.row);
    // Pin the whole keyed row. Other fields on that row can qualify the selected cell.
    if (row) return { text: row[column], digest: digestOf(JSON.stringify(header.map((name, index) => [name, row[index]]).sort())) };
  } catch { /* Unsupported or ambiguous content is whole-document evidence. */ }
}

/** Return stable locator candidates for caller-selected atomic fields. */
export function listSystemBLocators(body: string, format: 'json' | 'csv', fields: readonly string[], limit: number): SystemBLocator[] {
  if (Buffer.byteLength(body) > maxDocumentBytes || body.includes('\0') || limit <= 0) return [];
  try {
    if (format === 'json') {
      const allowed = new Set(fields.map(field => '/' + field.replaceAll('~', '~0').replaceAll('/', '~1')));
      return [...jsonStrings(body).keys()].filter(pointer => allowed.has(pointer)).slice(0, limit)
        .map(pointer => ({ kind: 'json-pointer', pointer }));
    }
    const table = csvTable(body);
    if (!table) return [];
    const allowed = fields.filter(field => table.header.includes(field));
    const locators: SystemBLocator[] = [];
    if (!allowed.length) return locators;
    for (const row of table.rows) {
      for (const column of allowed) {
        const locator = { kind: 'csv-cell' as const, row: row[table.id], column };
        if (validLocator(locator)) locators.push(locator);
        if (locators.length >= limit) return locators;
      }
    }
    return locators;
  } catch { return []; }
}

/** Derive a source from the exact document text verified by the trusted caller. */
export function makeSystemBFragmentSource(source: SystemBSource, locator: SystemBLocator): SystemBSource | undefined {
  if (source.fragment || source.version !== digestOf(source.text)) return;
  const selected = locate(source.text, locator);
  if (!selected?.text.trim() || Buffer.byteLength(selected.text) > 8192) return;
  const fragment: SystemBFragment = {
    locator: { ...locator }, documentId: source.id, documentVersion: source.version, digest: selected.digest,
  };
  return { ...source, ...fragmentIdentity(fragment), text: selected.text, fragment };
}

/** The trusted caller supplies the current full document, or undefined after deletion. */
export function systemBSourceCurrent(source: SystemBSourceRef, currentText?: string, wholeDocument = false): boolean {
  if (currentText === undefined) return false;
  const version = digestOf(currentText);
  if (!source.fragment) return source.version === version;
  if (source.fragment.documentVersion === version) return true;
  return !wholeDocument && locate(currentText, source.fragment.locator)?.digest === source.fragment.digest;
}
