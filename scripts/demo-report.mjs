/** @fileoverview Rebuilds the README's terminal example by checking the synthetic community board. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
const demo = fileURLToPath(new URL('../examples/demo-app', import.meta.url));
const sample = execFileSync(process.execPath, [cli, 'check', demo, '--fail-on', 'never'], { cwd: demo, encoding: 'utf8' });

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
