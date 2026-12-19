import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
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
const allowed: Record<string, { dir: string; deps: string[] }> = {
  contracts: { dir: 'packages/contracts', deps: [] },
  sdk: { dir: 'packages/sdk', deps: ['contracts'] },
  adapters: { dir: 'packages/adapters', deps: ['contracts', 'sdk'] },
  client: { dir: 'packages/client', deps: ['contracts'] },
  cli: { dir: 'packages/cli', deps: ['contracts', 'client'] },
  api: { dir: 'apps/api', deps: ['contracts', 'sdk', 'adapters'] },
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

function walkAst(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkAst(child, visit));
}

function propertyNameOf(expression: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  )
    return expression.argumentExpression.text;
  return undefined;
}

function resolveLocalModule(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const raw = resolve(dirname(fromFile), specifier);
  const candidates = raw.endsWith('.js')
    ? [raw.slice(0, -3) + '.ts', raw.slice(0, -3) + '.tsx']
    : [raw + '.ts', resolve(raw, 'index.ts'), raw];
  return candidates.find((candidate) => existsSync(candidate));
}

function runtimeImportSpecifiers(ast: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      if (
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((el) => el.isTypeOnly)
      )
        continue;
      specifiers.push(statement.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      !statement.isTypeOnly
    ) {
      if (
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.length > 0 &&
        statement.exportClause.elements.every((el) => el.isTypeOnly)
      )
        continue;
      specifiers.push(statement.moduleSpecifier.text);
    }
  }
  return specifiers;
}

function detectCycles(graph: Map<string, string[]>): string[][] {
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const dfs = (node: string) => {
    state.set(node, 'visiting');
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const status = state.get(next);
      if (status === 'visiting') {
        const start = stack.indexOf(next);
        cycles.push([...stack.slice(start), next]);
      } else if (!status && graph.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 'visited');
  };
  for (const node of graph.keys()) {
    if (!state.has(node)) dfs(node);
  }
  return cycles;
}

const failures: string[] = [];
const modelScript = await readFile(resolve(root, 'scripts/fetch-asr-model.sh'), 'utf8');
const modelChecksum = /^SHA256=([a-f0-9]{64})$/m.exec(modelScript)?.[1];
const providers = await readFile(resolve(root, 'packages/adapters/src/providers.ts'), 'utf8');
if (!modelChecksum || !providers.includes(`'${modelChecksum}'`))
  failures.push('Speech cache checksum must match the pinned ASR model');
const rootPackage = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
if (rootPackage.version !== RELEASE_VERSION)
  failures.push('Root and contract release versions differ');
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== `v${RELEASE_VERSION}`)
  failures.push('Release tag does not match package/API version');

for (const [name, { dir, deps: dependencies }] of Object.entries(allowed)) {
  const directory = resolve(root, dir);
  const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
  if (manifest.version !== RELEASE_VERSION) failures.push(`${name}: release version differs`);
  for (const imported of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
    if (
      imported.startsWith('@media-ingest/') &&
      !dependencies.includes(imported.slice('@media-ingest/'.length))
    )
      failures.push(`${name}: forbidden dependency ${imported}`);
  }
  const importGraph = new Map<string, string[]>();
  for (const path of await files(resolve(directory, 'src'))) {
    if (!path.endsWith('.ts')) continue;
    const source = await readFile(path, 'utf8');
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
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
        !['@media-ingest/contracts', 'node:crypto', 'node:util', 'zod'].includes(specifier)
      )
        failures.push(`${relative(root, path)}: unapproved SDK dependency ${specifier}`);
    }
    const edges = runtimeImportSpecifiers(ast)
      .map((specifier) => resolveLocalModule(path, specifier))
      .filter((target): target is string => target !== undefined);
    importGraph.set(path, edges);
  }
  for (const cycle of detectCycles(importGraph)) {
    failures.push(
      `${name}: circular runtime import ${cycle.map((file) => relative(root, file)).join(' -> ')}`,
    );
  }
}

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

// Repository policies that used to live only in AGENTS.md prose. Untracked, non-ignored files count.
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

const sourceFiles = new Map<string, { text: string; ast: ts.SourceFile }>();
async function parsedSource(path: string) {
  let cached = sourceFiles.get(path);
  if (!cached) {
    const text = await readFile(resolve(root, path), 'utf8');
    cached = { text, ast: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true) };
    sourceFiles.set(path, cached);
  }
  return cached;
}

// Logs leave the process only in the composition root, through the sanitizers in logging.ts.
for (const path of tracked.filter(
  (p) =>
    /^(packages\/(contracts|sdk|adapters|client)|apps\/api)\/src\/.*\.ts$/.test(p) &&
    !['apps/api/src/main.ts', 'apps/api/src/migrate.ts'].includes(p),
)) {
  const { ast } = await parsedSource(path);
  let foundConsole = false;
  walkAst(ast, (node) => {
    if (
      !foundConsole &&
      ts.isCallExpression(node) &&
      (ts.isPropertyAccessExpression(node.expression) ||
        ts.isElementAccessExpression(node.expression)) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'console'
    ) {
      foundConsole = true;
    }
  });
  if (foundConsole)
    failures.push(
      `${path}: console output outside main.ts; report through a callback and log with operationalErrorLog/jobFailureLog, which drop messages, URLs and tokens`,
    );
}

// Process environment reads stay at configuration and runtime-spawn boundaries.
const allowedEnvFiles = new Set([
  'apps/api/src/config.ts',
  'apps/api/src/migrate.ts',
  'packages/cli/src/cli.ts',
  'packages/cli/src/config.ts',
  'packages/adapters/src/subscription-runtime.ts',
  'packages/adapters/src/run-command.ts',
]);
for (const path of tracked.filter(
  (p) =>
    /^(packages\/(contracts|sdk|adapters|client|cli)|apps\/api)\/src\/.*\.ts$/.test(p) &&
    !allowedEnvFiles.has(p),
)) {
  const { ast } = await parsedSource(path);
  let readsEnv = false;
  walkAst(ast, (node) => {
    if (
      !readsEnv &&
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process' &&
      propertyNameOf(node) === 'env'
    ) {
      readsEnv = true;
    }
  });
  if (readsEnv)
    failures.push(
      `${path}: direct process.env access outside config boundary; accept typed options instead`,
    );
}

// ADR 0013: a held LISTEN connection keeps Neon Free compute from scaling to zero.
for (const path of tracked.filter((p) =>
  /^(packages\/(sdk|adapters)|apps\/api)\/src\/.*\.ts$/.test(p),
)) {
  const { ast } = await parsedSource(path);
  let usesListen = false;
  walkAst(ast, (node) => {
    if (usesListen) return;
    if (
      ts.isCallExpression(node) &&
      (ts.isPropertyAccessExpression(node.expression) ||
        ts.isElementAccessExpression(node.expression)) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'sql' &&
      propertyNameOf(node.expression) === 'listen'
    ) {
      usesListen = true;
    } else if (
      (ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node) ||
        ts.isStringLiteral(node)) &&
      /\bLISTEN\s+[A-Za-z_]\w*/.test(node.text)
    ) {
      usesListen = true;
    }
  });
  if (usesListen)
    failures.push(
      `${path}: PostgreSQL LISTEN/NOTIFY keeps Neon awake; wake workers in process (ADR 0013)`,
    );
}

// Contracts: JSON Schema must match runtime validation, so no validation-only refinements.
const bannedZodMethods = new Set([
  'refine',
  'superRefine',
  'transform',
  'preprocess',
  'check',
  'overwrite',
  'custom',
  'instanceof',
  'pipe',
  'codec',
  'catch',
]);
for (const path of tracked.filter(
  (p) => p.startsWith('packages/contracts/src/') && p.endsWith('.ts'),
)) {
  const { ast } = await parsedSource(path);
  walkAst(ast, (node) => {
    if (
      ts.isCallExpression(node) &&
      (ts.isPropertyAccessExpression(node.expression) ||
        ts.isElementAccessExpression(node.expression))
    ) {
      const name = propertyNameOf(node.expression);
      if (name && bannedZodMethods.has(name))
        failures.push(`${path}: .${name}() is invisible to JSON Schema; express it structurally`);
    }
  });
}

// Defense in depth: code and tests must never read .env files directly.
const fsReadNames = new Set([
  'readFile',
  'readFileSync',
  'open',
  'openSync',
  'createReadStream',
  'loadEnvFile',
]);
const envFilePattern = /(?:^|[/\\])\.env(?:\.local)?$/;
for (const path of tracked.filter(
  (p) => /^(packages|apps|scripts|test)\/.*\.ts$/.test(p) && p !== 'scripts/check-boundaries.ts',
)) {
  const { ast } = await parsedSource(path);
  walkAst(ast, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = ts.isIdentifier(node.expression)
      ? node.expression.text
      : propertyNameOf(node.expression);
    if (!callee || !fsReadNames.has(callee)) return;
    for (const arg of node.arguments) {
      walkAst(arg, (inner) => {
        if (ts.isStringLiteralLike(inner) && envFilePattern.test(inner.text))
          failures.push(`${path}: direct read of ${inner.text} is forbidden`);
      });
    }
  });
}

// Adapters: one concrete class per source kind and per provider, each in its own file.
for (const [directory, ids] of [
  ['packages/adapters/src/providers/', providerSchema.options],
  ['packages/adapters/src/sources/', sourceSchema.shape.kind.options],
] as const) {
  let concrete = 0;
  for (const path of tracked.filter((p) => p.startsWith(directory) && p.endsWith('.ts'))) {
    const { ast } = await parsedSource(path);
    const classes = ast.statements.filter(
      (node): node is ts.ClassDeclaration =>
        ts.isClassDeclaration(node) &&
        !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword),
    );
    if (classes.length > 1)
      failures.push(
        `${path}: one concrete adapter class per file; move helper classes outside ${directory} or use functions`,
      );
    concrete += classes.length;
  }
  if (concrete !== ids.length)
    failures.push(
      `${directory}: ${concrete} concrete classes for ${ids.length} contract IDs; each ID needs exactly one class here, helpers live elsewhere`,
    );
}

// Migrations: SQL files must be sequentially numbered 001..N and registered in migrations.ts.
const migrationFiles = (await readdir(resolve(root, 'packages/adapters/migrations/v3')))
  .filter((name) => name.endsWith('.sql'))
  .sort();
const migrationsSource = await readFile(
  resolve(root, 'packages/adapters/src/migrations.ts'),
  'utf8',
);
for (const [index, file] of migrationFiles.entries()) {
  const expectedPrefix = String(index + 1).padStart(3, '0') + '_';
  if (!file.startsWith(expectedPrefix))
    failures.push(`packages/adapters/migrations/v3/${file}: expected prefix ${expectedPrefix}`);
  if (!migrationsSource.includes(`'v3/${file}'`))
    failures.push(`packages/adapters/src/migrations.ts: unregistered migration ${file}`);
}

// ADRs: every numbered record must be listed in docs/adr/README.md.
const adrIndex = await readFile(resolve(root, 'docs/adr/README.md'), 'utf8');
for (const entry of (await readdir(resolve(root, 'docs/adr'))).sort()) {
  if (/^\d{4}-.*\.md$/.test(entry) && !adrIndex.includes(`(${entry})`))
    failures.push(`docs/adr/README.md: missing link to ${entry}`);
}

// Markdown: relative links resolve (oxfmt proseWrap=never keeps paragraphs on one line).
for (const path of tracked.filter((p) => p.endsWith('.md'))) {
  let fence = false;
  for (const [index, line] of (await readFile(resolve(root, path), 'utf8')).split('\n').entries()) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    for (const [, target] of line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g))
      if (!/^[a-z]+:/i.test(target!) && !existsSync(resolve(root, path, '..', target!)))
        failures.push(`${path}:${index + 1}: broken link ${target}`);
  }
}

// The image pins the native CLIs; the experimental audio path and operator docs name the same versions.
const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
const codexPin = /@openai\/codex@(\d+\.\d+\.\d+)/.exec(dockerfile)?.[1];
// The audio engine checks the model's input modalities, not the CLI version (ADR 0025), so the
// pin must only be exact and match what operators read.
for (const doc of ['README.md', 'docs/ubuntu-deployment.md'])
  if (!codexPin || !(await readFile(resolve(root, doc), 'utf8')).includes(`pins Codex ${codexPin}`))
    failures.push(`Dockerfile @openai/codex pin and ${doc} differ`);
if (!dockerfile.includes(rootPackage.packageManager))
  failures.push(`Dockerfile must install ${rootPackage.packageManager} like package.json`);
if (!/yt-dlp==\d+\.\d+\.\d+/.test(dockerfile))
  failures.push('Dockerfile must pin yt-dlp==<version>');
const [codex, claude] = ['@openai/codex', '@anthropic-ai/claude-code'].map(
  (pkg) => new RegExp(`${pkg}@(\\d+\\.\\d+\\.\\d+)`).exec(dockerfile)?.[1],
);
for (const doc of ['README.md', 'docs/ubuntu-deployment.md'])
  if (
    !(await readFile(resolve(root, doc), 'utf8')).includes(
      `pins Codex ${codex} and Claude Code ${claude}`,
    )
  )
    failures.push(`${doc}: must say the image pins Codex ${codex} and Claude Code ${claude}`);

// Claude's Read tool must stay denied on .env files.
const deny: string[] =
  JSON.parse(
    existsSync(resolve(root, '.claude/settings.json'))
      ? await readFile(resolve(root, '.claude/settings.json'), 'utf8')
      : '{}',
  ).permissions?.deny ?? [];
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
const errors = skill.slice(
  skill.indexOf('\n## Errors'),
  skill.indexOf('\n## ', skill.indexOf('\n## Errors') + 1),
);
for (const [, code] of errors.matchAll(/^\| (.+?) \|/gm))
  for (const [, name] of code!.matchAll(/`([a-z_]+)`/g))
    if (!runtime.includes(`'${name}'`))
      failures.push(`media-cli skill: unknown error code ${name}`);

if (failures.length) throw new Error(failures.join('\n'));
console.log(`Boundaries, ${operationIds.length} operations and release ${RELEASE_VERSION} aligned`);
