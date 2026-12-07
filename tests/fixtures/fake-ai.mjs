// Fake AI CLI for tests. Usage: node fake-ai.mjs <mode> [stateFile]
// Modes: valid | invalid-then-valid | hang | no-json
// If stateFile is given, one line "<cwd>" is appended per call (call counter + cwd record).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { setInterval } from 'node:timers';

const [mode, stateFile, tmpArg] = process.argv.slice(2);
let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

let calls = 0;
if (stateFile) {
  appendFileSync(stateFile, `${process.cwd()}\t${JSON.stringify(prompt.length)}\n`);
  calls = readFileSync(stateFile, 'utf8').trim().split('\n').length;
}

if (mode === 'hang') {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
} else if (mode === 'codex-like') {
  writeFileSync(`${tmpArg}/out.txt`, '{"classificazione":"from-out-txt","motivo":"file"}');
  process.stdout.write('{"classificazione":"from-stdout","motivo":"stdout"}');
} else if (mode === 'envelope') {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'ok:\n{"classificazione":"interessato","motivo":"env"}' }));
} else if (mode === 'envelope-error') {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Invalid API key - please log in' }));
} else if (mode === 'auth-fail') {
  process.stderr.write('Error: not authenticated, please login');
  process.exit(1);
} else if (mode === 'no-json') {
  process.stdout.write('sorry, no json here');
} else if (mode === 'invalid-then-valid' && calls < 2) {
  process.stdout.write('{"classificazione": 42}');
} else {
  process.stdout.write('Here you go:\n```json\n{"classificazione":"interessato","motivo":"ok"}\n```\n');
}
