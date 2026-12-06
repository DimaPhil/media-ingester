import { readFile, writeFile } from 'node:fs/promises';
import type { Command } from 'commander';
import type { MediaClient } from '@media-ingest/client';
import { isBinaryOperation, operations, operationIds } from '@media-ingest/contracts';
import { uploadFile } from './media-commands.js';
import { UsageError } from './output.js';

type JsonOptions = { input?: string; file?: string; output?: string };

async function inputJSON(
  options: JsonOptions,
  stdin: () => Promise<string>,
): Promise<Record<string, unknown>> {
  if (options.input && options.file) throw new UsageError('Use either --input or --file');
  const text =
    options.input ??
    (options.file === '-'
      ? await stdin()
      : options.file
        ? await readFile(options.file, 'utf8')
        : '{}');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UsageError('Input must be valid JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new UsageError('Input must be a JSON object');
  return data as Record<string, unknown>;
}
export function registerCatalogCommands(
  program: Command,
  client: () => Promise<MediaClient>,
  print: (value: unknown) => void,
  stdin: () => Promise<string>,
) {
  for (const id of operationIds) {
    const operation = operations[id];
    const command = program
      .command(id)
      .description(operation.description)
      .option('--input <json>', 'JSON request object')
      .option('--file <path>', 'Read JSON request from file; - reads stdin');
    const hasId = operation.path.includes(':id');
    const binary = isBinaryOperation(id);
    if (hasId) command.argument('[id]', binary ? 'ID from a result' : 'Job UUID');
    if (binary)
      command.option('-o, --output <path>', 'Write the bytes to a file instead of printing base64');
    if (id === 'upload') command.argument('[path]', 'Local file to upload');
    command.action(async (...args: unknown[]) => {
      const positional = hasId || id === 'upload';
      const value = positional ? (args[0] as string | undefined) : undefined;
      const options = args[positional ? 1 : 0] as JsonOptions;
      if (id === 'upload' && value) {
        if (options.input || options.file)
          throw new UsageError('Use upload <path> or a JSON request, not both');
        print(await uploadFile(await client(), value));
        return;
      }
      const input = await inputJSON(options, stdin);
      if (value) {
        if (input.id !== undefined && input.id !== value)
          throw new UsageError('Positional ID conflicts with JSON ID');
        input.id = value;
      }
      // Runtime catalog validation remains authoritative, including newly added commands.
      const result = await (await client()).call(id, input as never);
      if (binary && options.output) {
        const { data, ...summary } = result as { data: string };
        const bytes = Buffer.from(data, 'base64');
        await writeFile(options.output, bytes);
        print({ ...summary, bytes: bytes.length, path: options.output });
        return;
      }
      print(result);
    });
  }
}
