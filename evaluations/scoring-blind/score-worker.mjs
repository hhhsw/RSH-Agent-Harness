import { readFileSync } from 'node:fs';

const scorer = await import(new URL(process.argv[2], import.meta.url));
const { sources, cases } = JSON.parse(readFileSync(0, 'utf8'));
const observations = cases.map(({ id, task, check, source, document, readEvidence }) => {
  const scores = scorer.scoreSemantics(task, 0, { value: document }, sources[source], () => readEvidence);
  return { id, verdict: scores[check] };
});
process.stdout.write(JSON.stringify({ version: scorer.scientificSemanticsVersion ?? null, observations }));
