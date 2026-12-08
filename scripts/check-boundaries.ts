import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import ts from 'typescript';
import {
  RELEASE_VERSION,
  operationIds,
  operations,
  openApiDocument,
  providerSchema,
  sourceSchema,
  stageSchema,
} from '../packages/contracts/src/index.js';

const root = resolve(import.meta.dirname, '..');
const allowed: Record<string, string[]> = {
  contracts: [],
  sdk: ['contracts'],
  adapters: ['contracts', 'sdk'],
  client: ['contracts'],
  cli: ['contracts', 'client'],
};
async function files(path: string): Promise<string[]> {
  return (
    await Promise.all(
      (await readdir(path, { withFileTypes: true })).map((entry) =>
        entry.isDirectory()
          ? files(resolve(path, entry.name))
          : Promise.resolve([resolve(path, entry.name)]),
      ),
    )
  ).flat();
}
const failures: string[] = [];
const rootPackage = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
if (rootPackage.version !== RELEASE_VERSION)
  failures.push('Root and contract release versions differ');
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== `v${RELEASE_VERSION}`)
  failures.push('Release tag does not match package/API version');
for (const [name, dependencies] of Object.entries(allowed)) {
  const directory = resolve(root, 'packages', name);
  const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
  if (manifest.version !== RELEASE_VERSION) failures.push(`${name}: release version differs`);
  for (const imported of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
    if (
      imported.startsWith('@media-ingest/') &&
      !dependencies.includes(imported.slice('@media-ingest/'.length))
    )
      failures.push(`${name}: forbidden dependency ${imported}`);
  }
  for (const path of await files(resolve(directory, 'src'))) {
    if (!path.endsWith('.ts')) continue;
    const source = await readFile(path, 'utf8');
    for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
      if (
        specifier.startsWith('@media-ingest/') &&
        !dependencies.includes(specifier.slice('@media-ingest/'.length))
      )
        failures.push(`${relative(root, path)}: forbidden import ${specifier}`);
      if (specifier.startsWith('.') && !resolve(path, '..', specifier).startsWith(directory + '/'))
        failures.push(`${relative(root, path)}: import escapes package`);
      if (
        name === 'sdk' &&
        !specifier.startsWith('.') &&
        !['@media-ingest/contracts', 'node:crypto', 'node:util'].includes(specifier)
      )
        failures.push(`${relative(root, path)}: unapproved SDK dependency ${specifier}`);
    }
  }
}
const api = JSON.parse(await readFile(resolve(root, 'apps/api/package.json'), 'utf8'));
if (api.version !== RELEASE_VERSION) failures.push('API release version differs');
const routes = new Set<string>();
for (const id of operationIds) {
  const route = `${operations[id].method} ${operations[id].path}`;
  if (routes.has(route)) failures.push(`Duplicate route ${route}`);
  routes.add(route);
}
const apiIds = Object.values(openApiDocument().paths)
  .flatMap((path) =>
    Object.values(path as Record<string, { operationId: string }>).map((op) => op.operationId),
  )
  .sort();
if (JSON.stringify(apiIds) !== JSON.stringify([...operationIds].sort()))
  failures.push('OpenAPI operation coverage differs');
// Claude Code reads AGENTS.md only while no CLAUDE.md applies, so one stray copy, even an
// ignored one, silently replaces the repository policy for Claude sessions.
async function claudeInstructionFiles(path: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name);
    if (
      entry.isDirectory() &&
      !['node_modules', '.git', '.pnpm-store', '.media'].includes(entry.name)
    )
      found.push(...(await claudeInstructionFiles(child)));
    else if (entry.isFile() && ['CLAUDE.md', 'CLAUDE.local.md'].includes(entry.name))
      found.push(child);
  }
  return found;
}
for (const path of await claudeInstructionFiles(root))
  failures.push(
    `${relative(root, path)}: Claude Code ignores AGENTS.md while it exists; move it into AGENTS.md`,
  );
// Repository policies that used to live only in AGENTS.md prose. Untracked files count too.
const tracked = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  {
    cwd: root,
    encoding: 'utf8',
  },
)
  .split('\0')
  .filter((path) => path && existsSync(resolve(root, path)));
for (const path of tracked.filter((p) => /\.(tgz|tar\.gz)$/.test(p)))
  failures.push(`${path}: build artifact in the source tree; release tarballs belong in release/`);
// Contracts: JSON Schema must match runtime validation, so no validation-only refinements.
for (const path of tracked.filter((p) => p.startsWith('packages/contracts/src/'))) {
  const source = await readFile(resolve(root, path), 'utf8');
  for (const match of source.matchAll(/\.(refine|superRefine|transform|preprocess|check)\(/g))
    failures.push(`${path}: .${match[1]}() is invisible to JSON Schema; express it structurally`);
}
// Adapters: one concrete class per source kind and per provider, each in its own file.
for (const [directory, ids] of [
  ['packages/adapters/src/providers/', providerSchema.options],
  ['packages/adapters/src/sources/', sourceSchema.shape.kind.options],
] as const) {
  let concrete = 0;
  for (const path of tracked.filter((p) => p.startsWith(directory) && p.endsWith('.ts'))) {
    const file = ts.createSourceFile(
      path,
      await readFile(resolve(root, path), 'utf8'),
      ts.ScriptTarget.Latest,
    );
    const classes = file.statements.filter(
      (node): node is ts.ClassDeclaration =>
        ts.isClassDeclaration(node) &&
        !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword),
    );
    if (classes.length > 1) failures.push(`${path}: one concrete adapter class per file`);
    concrete += classes.length;
  }
  if (concrete !== ids.length)
    failures.push(`${directory}: ${concrete} concrete classes for ${ids.length} contract IDs`);
}
// Markdown: relative links resolve (oxfmt proseWrap=never keeps paragraphs on one line).
for (const path of tracked.filter((p) => p.endsWith('.md'))) {
  let fence = false;
  for (const [index, line] of (await readFile(resolve(root, path), 'utf8')).split('\n').entries()) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    for (const [, target] of line.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g))
      if (!/^[a-z]+:/i.test(target!) && !existsSync(resolve(root, path, '..', target!)))
        failures.push(`${path}:${index + 1}: broken link ${target}`);
  }
}
// The image pins the native Codex CLI that the experimental audio path checks at runtime.
const codexPin = /@openai\/codex@(\d+\.\d+\.\d+)/.exec(
  await readFile(resolve(root, 'Dockerfile'), 'utf8'),
)?.[1];
if (
  !codexPin ||
  !(await readFile(resolve(root, 'packages/adapters/src/codex-audio.ts'), 'utf8')).includes(
    `'codex-cli ${codexPin}'`,
  )
)
  failures.push('Dockerfile @openai/codex pin and codex-audio.ts version check differ');
// Claude's Read tool must stay denied on .env files.
const deny: string[] =
  JSON.parse(await readFile(resolve(root, '.claude/settings.json'), 'utf8')).permissions?.deny ??
  [];
for (const rule of ['Read(./.env)', 'Read(./.env.local)', 'Read(**/.env)', 'Read(**/.env.local)'])
  if (!deny.includes(rule)) failures.push(`.claude/settings.json: missing deny ${rule}`);
// Agent-facing text must name only stages and error codes that exist.
const skill = await readFile(
  resolve(root, 'packages/cli/.agents/skills/media-cli/SKILL.md'),
  'utf8',
);
for (const stage of stageSchema.options)
  if (!['completed', 'failed'].includes(stage) && !skill.includes(`\`${stage}\``))
    failures.push(`media-cli skill: stage ${stage} is undocumented`);
const runtime = (
  await Promise.all(
    tracked
      .filter((p) => /^(packages\/(sdk|adapters)|apps\/api)\/src\/.*\.ts$/.test(p))
      .map((p) => readFile(resolve(root, p), 'utf8')),
  )
).join('\n');
for (const [, code] of skill.matchAll(/^\| (.+?) \|/gm))
  for (const [, name] of code!.matchAll(/`([a-z_]+)`/g))
    if (!runtime.includes(`'${name}'`))
      failures.push(`media-cli skill: unknown error code ${name}`);
if (failures.length) throw new Error(failures.join('\n'));
console.log(`Boundaries, ${operationIds.length} operations and release ${RELEASE_VERSION} aligned`);
