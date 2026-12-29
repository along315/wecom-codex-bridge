#!/usr/bin/env node
import { writeFile, appendFile, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex-cli 0.99.0');
  process.exit(0);
}
if (args.includes('--help')) {
  console.log('Usage: codex exec [OPTIONS] [PROMPT] [COMMAND]\nCommands: resume');
  process.exit(0);
}
if (args[0] === '--descendant') {
  process.on('SIGTERM', () => {});
  setInterval(() => appendFile(process.env.FAKE_HEARTBEAT, '.'), 20);
} else {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const output = args[args.indexOf('--output-last-message') + 1];
  if (process.env.FAKE_RECORD) {
    await writeFile(process.env.FAKE_RECORD, JSON.stringify({
      args, prompt, cwd: process.cwd(), output,
      outputDirMode: (await stat(path.dirname(output))).mode & 0o777,
      env: {
        WECOM_BOT_SECRET: process.env.WECOM_BOT_SECRET,
        WECOM_BOT_ID: process.env.WECOM_BOT_ID,
        WECOM_SECRET: process.env.WECOM_SECRET,
        BOT_SECRET: process.env.BOT_SECRET,
        CODEX_HOME: process.env.CODEX_HOME,
        MCP_DATABASE_TOKEN: process.env.MCP_DATABASE_TOKEN,
      },
    }));
  }
  const mode = process.env.FAKE_CODEX_MODE || 'success';
  if (mode === 'hang' || mode === 'descendant') {
    process.on('SIGTERM', () => {});
    if (mode === 'descendant') spawn(process.execPath, [new URL(import.meta.url).pathname, '--descendant'], { stdio: 'ignore' });
    setInterval(() => {}, 1000);
  } else {
    // JSONL can be split across reads; final result must come from the file.
    process.stdout.write('{"type":"thread.st');
    await new Promise(resolve => setTimeout(resolve, 5));
    process.stdout.write('arted","thread_id":"thread-from-event"}\n');
    console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: 'not the authoritative answer'}}));
    if (mode === 'null-event') console.log('null');
    if (mode === 'invalid-json') console.log('invalid event');
    if (mode === 'overflow') process.stdout.write('x'.repeat(2 * 1024 * 1024));
    if (mode === 'stderr') process.stderr.write('sensitive credential'.repeat(20000));
    if (mode !== 'missing') await writeFile(output, mode === 'empty' ? ' \n' : '最终回答 🐈\n');
    if (mode === 'failed') console.log(JSON.stringify({type: 'turn.failed', error: {message: 'private-secret'}}));
    if (mode !== 'no-completion' && mode !== 'failed') console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 1, cached_input_tokens: 0, output_tokens: 2}}));
    if (mode === 'nonzero') {
      process.stderr.write('private-secret');
      process.exitCode = 7;
    }
  }
}
