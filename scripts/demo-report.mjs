/** @fileoverview Rebuilds the README's terminal example by checking the synthetic community board. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyzeProject, buildReport } from '../dist/node/index.js';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
const demo = fileURLToPath(new URL('../examples/demo-app', import.meta.url));
const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
const hasCheck = /^\s+check(?:\s|\[)/m.test(help);

const sample = hasCheck
  ? execFileSync(process.execPath, [cli, 'check', demo, '--fail-on', 'never'], { cwd: demo, encoding: 'utf8' })
  : await previewReport();

if (process.argv.includes('--write-readme')) {
  const readme = new URL('../README.md', import.meta.url);
  const content = fs.readFileSync(readme, 'utf8');
  const marker = /(<!-- demo-report:start -->\n)[\s\S]*?(\n<!-- demo-report:end -->)/;
  if (!marker.test(content)) throw new Error('Could not find the demo report in README.md');
  const block = ['```text', sample.trim(), '```'].join('\n');
  fs.writeFileSync(readme, content.replace(marker, (_match, start, end) => start + block + end));
} else {
  process.stdout.write(sample);
}

// The Week 3 base has the report builder before the terminal command. Use its
// actual answers and receipts so the example is grounded even on that checkout.
async function previewReport() {
  const { atlas } = await analyzeProject(demo, { allLanguages: false, cache: 'off' });
  const report = buildReport(atlas);
  const items = new Map(report.questions.flatMap((q) => q.items).map((item) => [item.id, item]));
  const lines = [report.headline, '', 'Look at this'];
  for (const [index, id] of report.lookAtThis.entries()) {
    const item = items.get(id);
    lines.push(`  ${index + 1}. ${item.sentence}`);
    for (const receipt of item.receipt) {
      lines.push(`     ${receipt.path}:${receipt.line}${receipt.code ? `  ${receipt.code}` : ''}`);
    }
    lines.push(`     Fix prompt: app-atlas check --prompt ${index + 1}`, '');
  }
  for (const question of report.questions) {
    lines.push(`  ${question.number}. ${question.question} ${question.answer}`);
  }
  return `${lines.join('\n')}\n`;
}
