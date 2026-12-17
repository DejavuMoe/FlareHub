#!/usr/bin/env bun
import { readFile, writeFile } from 'node:fs/promises';
import type { Io } from './context';
import { run } from './main';

/** Reads one line from the terminal; with `secret`, in raw mode without echoing it. */
function prompt(question: string, opts: { secret?: boolean } = {}): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    let answer = '';
    const raw = Boolean(opts.secret && stdin.isTTY);
    const finish = (error?: Error) => {
      stdin.off('data', onData);
      if (raw) stdin.setRawMode(false);
      stdin.pause();
      if (raw) process.stderr.write('\n');
      if (error) reject(error);
      else resolve(answer);
    };
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') {
          finish();
          process.exit(130);
        }
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u007f' || char === '\b') answer = answer.slice(0, -1);
        else if (char >= ' ') answer += char;
      }
    };
    if (raw) stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    stdin.once('end', () => finish());
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const io: Io = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  env: process.env,
  stdinIsTTY: Boolean(process.stdin.isTTY),
  stdoutIsTTY: Boolean(process.stdout.isTTY),
  fetch: (input, init) => fetch(input, init),
  prompt,
  readStdin,
  readFile: (path) => readFile(path, 'utf8'),
  writeFile: (path, text) => writeFile(path, text, 'utf8'),
};

process.exitCode = await run(process.argv.slice(2), io);
