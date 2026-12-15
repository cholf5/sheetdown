#!/usr/bin/env node
/**
 * `sd` 的可执行入口：只负责把 argv 交给 `run`，并把返回码落到进程上。
 */
import { run } from './main.js';

process.exitCode = await run(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  stdin: process.stdin,
});
