import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import { operationIds, operations, RELEASE_VERSION } from '@media-ingest/contracts';
import { publicError } from './errors.js';
import type { OperationDispatcher } from './operations.js';

export function createMediaMcpHandler(
  dispatch: OperationDispatcher,
  report: (error: unknown) => void,
) {
  return createMcpHandler(
    ({ authInfo }) => {
      const ownerId = authInfo?.extra?.ownerId;
      const server = new McpServer({ name: 'media-ingest', version: RELEASE_VERSION });
      for (const id of operationIds) {
        const operation = operations[id];
        if (
          !authInfo ||
          typeof ownerId !== 'string' ||
          (operation.scope !== null && !authInfo.scopes.includes(operation.scope))
        )
          continue;
        server.registerTool(
          `media_${id}`,
          {
            description: operation.description,
            inputSchema: operation.input as z.ZodType,
            outputSchema: operation.output as z.ZodType,
            annotations: {
              readOnlyHint: operation.scope !== 'media:write',
              // Cancel stops work in progress; nothing else here ends or discards anything.
              destructiveHint: id === 'cancel',
              openWorldHint: id === 'submit' || id === 'resolve' || id === 'download',
              idempotentHint: operation.scope !== 'media:write',
            },
          },
          async (input) => {
            try {
              const value = await dispatch(ownerId, authInfo.scopes, id, input);
              return {
                content: [{ type: 'text' as const, text: JSON.stringify(value) }],
                structuredContent: value as Record<string, unknown>,
              };
            } catch (thrown) {
              const { error, report: unexpected } = publicError(thrown);
              if (unexpected) report(thrown);
              // No structuredContent: clients validate it against the tool's output schema even
              // on errors, so the error object travels as a second, JSON text block.
              return {
                isError: true,
                content: [
                  { type: 'text' as const, text: `${error.code}: ${error.message}` },
                  { type: 'text' as const, text: JSON.stringify({ error }) },
                ],
              };
            }
          },
        );
      }
      return server;
    },
    { responseMode: 'json' },
  );
}
