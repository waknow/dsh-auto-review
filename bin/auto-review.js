#!/usr/bin/env node
import { main } from '../src/cli.js';

try {
  const code = await main(process.argv.slice(2));
  process.exitCode = code ?? 0;
} catch (err) {
  process.stderr.write(`auto-review 错误: ${err && err.message ? err.message : String(err)}\n`);
  if (process.env.AUTO_REVIEW_DEBUG && err && err.stack) process.stderr.write(`${err.stack}\n`);
  process.exitCode = 1;
}
