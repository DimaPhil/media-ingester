import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const manifests = [
  'package.json',
  'packages/contracts/package.json',
  'packages/sdk/package.json',
  'packages/adapters/package.json',
  'packages/client/package.json',
  'packages/cli/package.json',
  'apps/api/package.json',
];
const operationsPath = 'packages/contracts/src/operations.ts';
const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Rewrites `export const RELEASE_VERSION = '...'` in `operations.ts` using the TypeScript AST
 * rather than regex find-and-replace, preserving quote style and surrounding syntax.
 */
function rewriteReleaseVersion(source: string, nextVersion: string): string {
  const file = ts.createSourceFile(operationsPath, source, ts.ScriptTarget.Latest, true);
  let target: ts.StringLiteral | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'RELEASE_VERSION' &&
      node.initializer &&
      ts.isStringLiteral(node.initializer)
    ) {
      target = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!target)
    throw new Error(`Could not locate RELEASE_VERSION string literal in ${operationsPath}`);
  const start = target.getStart(file);
  const end = target.getEnd();
  const quote = source[start] === '"' ? '"' : "'";
  return `${source.slice(0, start)}${quote}${nextVersion}${quote}${source.slice(end)}`;
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const version = args.find((arg) => !arg.startsWith('--'));
if (!version || !semverPattern.test(version)) {
  throw new Error('Usage: tsx scripts/bump-version.ts <semver> [--dry-run]');
}

const planned: Array<{ path: string; next: string }> = [];
for (const path of manifests) {
  const absolute = resolve(root, path);
  const manifest = JSON.parse(await readFile(absolute, 'utf8')) as { version: string };
  manifest.version = version;
  planned.push({ path, next: JSON.stringify(manifest, null, 2) + '\n' });
}
const operationsAbsolute = resolve(root, operationsPath);
const operationsSource = await readFile(operationsAbsolute, 'utf8');
planned.push({ path: operationsPath, next: rewriteReleaseVersion(operationsSource, version) });

if (dryRun) {
  for (const item of planned) console.log(`[dry-run] would update ${item.path} -> ${version}`);
} else {
  for (const item of planned) await writeFile(resolve(root, item.path), item.next, 'utf8');
  console.log(`Updated ${planned.length} files to version ${version}`);
}
