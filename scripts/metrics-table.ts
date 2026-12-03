/** Prints the metric catalog as a markdown table (paste into README.md after changing the catalog). */
import { METRICS } from '../src/metrics/catalog.js';

const esc = (s: string): string => s.replace(/\|/g, '\|');
console.log('| id | Metric | Counts | Words people use |\n| --- | --- | --- | --- |');
for (const m of METRICS) console.log(`| \`${m.id}\` | ${esc(m.label)} | ${esc(m.description)} | ${esc(m.aliases.slice(0, 5).join(', '))} |`);
