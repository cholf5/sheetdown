#!/usr/bin/env node
/**
 * 依赖图自检：包之间的边必须与 package.json 里声明的依赖一致，而且不许成环。
 *
 * 规则：
 * 1. 源码里 import 的 `@sheetdown/*` 必须在 dependencies 里声明；
 * 2. dependencies 里声明的 `@sheetdown/*` 必须真的被 import（防"空声明"制造假边与环）；
 *    例外：还没写任何 import 的骨架包（conformance 这类），允许先声明将来的依赖；
 * 3. 禁止边：check → workbook（诊断原语不认识 workbook，方向是 workbook → check）。
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const PACKAGES_DIR = path.resolve('packages');
const FORBIDDEN = new Map([['@sheetdown/check', ['@sheetdown/workbook']]]);

async function listSourceFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listSourceFiles(full)));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

const packages = (await readdir(PACKAGES_DIR, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const graph = new Map();
const problems = [];

for (const name of packages) {
  const dir = path.join(PACKAGES_DIR, name);
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  const declared = new Set(
    Object.keys(manifest.dependencies ?? {}).filter((dep) => dep.startsWith('@sheetdown/')),
  );

  const used = new Set();
  let files = [];
  try {
    files = await listSourceFiles(path.join(dir, 'src'));
  } catch {
    files = [];
  }
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const match of text.matchAll(/from\s+['"](@sheetdown\/[a-z0-9-]+)['"]/g)) {
      used.add(match[1]);
    }
  }

  for (const dep of used) {
    if (!declared.has(dep)) {
      problems.push(`${name}：源码 import 了 ${dep}，但 package.json 没声明`);
    }
  }
  // 骨架包（一个字都没 import）允许先声明将来的依赖
  if (used.size > 0) {
    for (const dep of declared) {
      if (!used.has(dep)) {
        problems.push(`${name}：package.json 声明了 ${dep}，但源码没有用到（空声明）`);
      }
    }
  }
  for (const [from, forbidden] of FORBIDDEN) {
    if (manifest.name !== from) continue;
    for (const dep of forbidden) {
      if (used.has(dep) || declared.has(dep)) problems.push(`${from} 不得依赖 ${dep}`);
    }
  }

  graph.set(manifest.name, [...used]);
}

// 环检测（DFS）
const visiting = new Set();
const done = new Set();
const walk = (node, trail) => {
  if (done.has(node)) return;
  if (visiting.has(node)) {
    problems.push(`依赖成环：${[...trail, node].join(' → ')}`);
    return;
  }
  visiting.add(node);
  for (const dep of graph.get(node) ?? []) walk(dep, [...trail, node]);
  visiting.delete(node);
  done.add(node);
};
for (const node of graph.keys()) walk(node, []);

if (problems.length > 0) {
  console.error(`依赖图自检失败：\n- ${problems.join('\n- ')}`);
  process.exit(1);
}

const edges = [...graph].flatMap(([from, deps]) => deps.map((dep) => `${from} → ${dep}`)).sort();
console.log(`依赖图自检通过（${graph.size} 个包、${edges.length} 条边）：`);
for (const edge of edges) console.log(`  ${edge}`);
