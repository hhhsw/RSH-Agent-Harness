import type { ResearchLocation } from './evidence-types';

const fields = ['metric', 'value', 'unit', 'dataset', 'dataset version', 'split', 'setting'] as const;
type Field = typeof fields[number];
const decimalPattern = /^([+-]?)(\d{1,18})(?:\.(\d{1,12}))?$/u;
// GFM type-6 HTML blocks stay raw through the next blank line, including after a closing tag.
const blankTerminatedHtml = new RegExp('^ {0,3}</?(?:' + [
  'address', 'article', 'aside', 'base', 'basefont', 'blockquote', 'body', 'caption', 'center',
  'col', 'colgroup', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
  'figure', 'footer', 'form', 'frame', 'frameset', 'h[1-6]', 'head', 'header', 'hr', 'html',
  'iframe', 'legend', 'li', 'link', 'main', 'menu', 'menuitem', 'nav', 'noframes', 'ol', 'optgroup',
  'option', 'p', 'param', 'section', 'source', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'title', 'tr', 'track', 'ul',
].join('|') + ')(?=[ \\t]|/?>|$)', 'iu');
const blankLine = /^[ \t]*$/u;
const cdataEnd = /\]\]>/u;
const thematicBreak = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const attribute = String.raw`[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^ \t"'=<>\x60]+))?`;
const standaloneHtmlTag = new RegExp(
  String.raw`^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+` + attribute +
  String.raw`)*[ \t]*/?>|</[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$`, 'u',
);

export interface ResearchMeasurement {
  readonly metric: string;
  readonly value: string;
  readonly unit: string;
  readonly dataset: string;
  readonly datasetVersion: string;
  readonly split: string;
  readonly setting: string;
}

export type ReportTableResult =
  | { readonly measurement: ResearchMeasurement; readonly location: ResearchLocation }
  | { readonly issue: 'metric-missing' | 'metric-ambiguous' | 'invalid-measurement' };

interface Decimal { readonly units: bigint; readonly precision: number }

function decimal(input: string): Decimal | undefined {
  const match = decimalPattern.exec(input);
  if (!match) return undefined;
  const [, sign, whole, fraction = ''] = match;
  return { units: BigInt(sign + whole + fraction), precision: fraction.length };
}

function inAccuracyRange(value: Decimal, limit: bigint): boolean {
  return value.units >= 0n && value.units <= limit * 10n ** BigInt(value.precision);
}

function cells(line: string): readonly string[] {
  if (/^(?: {4}| {0,3}\t)/u.test(line)) return [];
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return [];
  return trimmed.slice(1, -1).split('|').map(cell => cell.trim());
}

// 只承认约定 Markdown 表中的唯一目标指标，跳过围栏、注释、头部元数据与原始 HTML 中看似表格的文本。
export function findReportMeasurement(text: string, metric: string): ReportTableResult {
  const lines = text.split(/\r\n|\n|\r/u);
  let columns: readonly string[] = [];
  let headerLine = 0;
  let tableHeading: string | undefined;
  let fence: string | undefined;
  let comment = false;
  let rawBlock: RegExp | undefined;
  let frontMatter = false;
  let paragraphOpen = false;
  let matching: ReportTableResult | undefined;
  for (const [index, quote] of lines.entries()) {
    const insideParagraph = paragraphOpen;
    paragraphOpen = false;
    if (index === 0 && /^\uFEFF?---\s*$/u.test(quote)) {
      frontMatter = true;
      continue;
    }
    if (frontMatter) {
      if (/^(?:---|\.\.\.)\s*$/u.test(quote)) frontMatter = false;
      continue;
    }
    if (rawBlock) {
      if (rawBlock.test(quote)) rawBlock = undefined;
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(quote);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (!comment && /^ {0,3}<!\[CDATA\[/u.test(quote)) {
      if (!cdataEnd.test(quote)) rawBlock = cdataEnd;
      columns = [];
      continue;
    }
    if (comment || quote.includes('<!--')) {
      let offset = comment ? 0 : quote.indexOf('<!--') + 4;
      let close = quote.indexOf('-->', offset);
      while (close >= 0) {
        offset = quote.indexOf('<!--', close + 3);
        if (offset < 0) break;
        close = quote.indexOf('-->', offset + 4);
      }
      comment = close < 0;
      columns = [];
      continue;
    }
    if (marker) {
      fence = marker[1];
      columns = [];
      continue;
    }
    const tag = /^ {0,3}<(pre|script|style|textarea|code|template)(?:\s|>|$)/iu.exec(quote);
    if (tag) {
      const closing = new RegExp('</' + tag[1] + '\\s*>', 'iu');
      if (!closing.test(quote)) rawBlock = closing;
      columns = [];
      continue;
    }
    // Unlike known block tags, a standalone tag does not interrupt a paragraph.
    if (blankTerminatedHtml.test(quote) || !insideParagraph && standaloneHtmlTag.test(quote)) {
      rawBlock = blankLine;
      columns = [];
      continue;
    }
    const heading = /^ {0,3}#{1,6}\s+(.{1,160})$/u.exec(quote);
    if (heading) tableHeading = heading[1].trim();
    const row = cells(quote);
    paragraphOpen = !heading && !row.length && !blankLine.test(quote) && !thematicBreak.test(quote) &&
      !/^(?: {4}| {0,3}\t)/u.test(quote);
    const separator = cells(lines[index + 1] ?? '');
    const isHeader = row.length > 0 && separator.length === row.length && separator.every(cell => /^:?-{3,}:?$/u.test(cell));
    if (isHeader) {
      const normalized = row.map(cell => cell.toLowerCase());
      columns = normalized.includes('metric') ? normalized : [];
      headerLine = index + 1;
      continue;
    }
    if (!row.length) columns = [];
    if (!columns.length || index <= headerLine) continue;
    const field = (name: Field) => row[columns.indexOf(name)] ?? '';
    if (field('metric').toLowerCase() !== metric) continue;
    if (matching) return { issue: 'metric-ambiguous' };
    const complete = row.length === columns.length && fields.every(name =>
      columns.indexOf(name) === columns.lastIndexOf(name) && field(name).length > 0 && field(name).length <= 160
      && !/[\x00-\x1f\x7f]/u.test(field(name)) && !/^(?:[-—–]+|unknown|n\/a|not reported)$/iu.test(field(name)),
    );
    const value = decimal(field('value'));
    const unit = field('unit');
    if (!complete || Buffer.byteLength(quote) > 2000 || !value ||
        (metric === 'accuracy' && (unit === '%' || unit === 'ratio') && !inAccuracyRange(value, unit === '%' ? 100n : 1n))) {
      matching = { issue: 'invalid-measurement' };
      continue;
    }
    matching = {
      measurement: {
        metric: field('metric'), value: field('value'), unit, dataset: field('dataset'),
        datasetVersion: field('dataset version'), split: field('split'), setting: field('setting'),
      },
      location: { headerLine, headerQuote: lines[headerLine - 1], rowLine: index + 1, quote, tableHeading },
    };
  }
  return matching ?? { issue: 'metric-missing' };
}

// 对齐小数位后使用整数计算，比较和显示差值都保留原始十进制精度。
export function exactDifference(left: string, right: string): { readonly order: number; readonly absolute: string } {
  // The parser has checked both values before comparison.
  const a = decimal(left)!;
  const b = decimal(right)!;
  const precision = Math.max(a.precision, b.precision);
  const difference = a.units * 10n ** BigInt(precision - a.precision) - b.units * 10n ** BigInt(precision - b.precision);
  const negative = difference < 0n;
  const digits = (negative ? -difference : difference).toString().padStart(precision + 1, '0');
  const absolute = precision ? digits.slice(0, -precision) + '.' + digits.slice(-precision) : digits;
  return { order: negative ? -1 : Number(difference > 0n), absolute };
}
