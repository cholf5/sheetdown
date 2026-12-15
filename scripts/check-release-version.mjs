#!/usr/bin/env node
/**
 * 版本号唯一来源守卫：**tag 必须恰好是 `v` + `apps/desktop/package.json` 的 version**。
 *
 * 用法：
 *   node scripts/check-release-version.mjs                 # 只打印当前版本（本地用）
 *   node scripts/check-release-version.mjs v0.1.0-alpha.1  # 与 version 比对
 *   node scripts/check-release-version.mjs --tag v0.1.0-alpha.1
 *
 * 发版工作流用 `--tag "$TAG"`；不一致就非零退出，构建不会开始。
 * 没有 tag 时不做比对（main 上的普通提交本来就没有 tag），只打印，方便人工核对。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_JSON = path.join(ROOT, 'apps', 'desktop', 'package.json');

/**
 * tag 与 version 不一致时返回一句人话；一致返回 `null`。
 * 要求**恰好**是 `v${version}`：`0.1.0-alpha.1`、`v0.1.0` 都不算。
 */
export function tagVersionProblem(tag, version) {
  const expected = `v${version}`;
  if (tag === expected) return null;
  return `tag "${tag}" 与 apps/desktop/package.json 的 version "${version}" 不一致：tag 必须恰好是 "${expected}"。`;
}

/** `--tag x` / `--tag=x` / 第一个位置参数 / 环境变量，按这个顺序取。 */
export function parseTag(argv, env = {}) {
  const glued = argv.find((argument) => argument.startsWith('--tag='));
  if (glued !== undefined) return glued.slice('--tag='.length);
  const index = argv.indexOf('--tag');
  if (index !== -1) return argv[index + 1] ?? '';
  const positional = argv.find((argument) => !argument.startsWith('-'));
  if (positional !== undefined) return positional;
  return env.RELEASE_TAG ?? env.GITHUB_REF_NAME ?? '';
}

export function readDesktopVersion() {
  const parsed = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'));
  if (typeof parsed.version !== 'string' || parsed.version === '') {
    throw new Error(`${PACKAGE_JSON} 里没有 version。`);
  }
  return parsed.version;
}

function main() {
  const version = readDesktopVersion();
  const tag = parseTag(process.argv.slice(2), process.env);

  if (tag === '') {
    console.log(
      `apps/desktop/package.json 的 version 是 ${version}。` +
        ' 没有给 tag，只打印；发版时会拿 tag 做一致性检查。',
    );
    return 0;
  }

  const problem = tagVersionProblem(tag, version);
  if (problem !== null) {
    console.error(problem);
    return 1;
  }
  console.log(`版本一致：tag ${tag} = apps/desktop/package.json ${version}`);
  return 0;
}

const invokedPath =
  process.argv[1] === undefined ? null : pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  process.exitCode = main();
}
