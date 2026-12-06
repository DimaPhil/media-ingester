import { z } from 'zod';
import { isBinaryOperation, operationIds, operations, RELEASE_VERSION } from './operations.js';

export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
}
export function contractDocument() {
  return operationIds.map((id) => ({
    id,
    ...operations[id],
    input: jsonSchema(operations[id].input),
    output: jsonSchema(operations[id].output),
  }));
}
export function openApiDocument() {
  const paths: Record<string, unknown> = {};
  for (const id of operationIds) {
    const op = operations[id];
    const path = op.path.replace(/:([a-zA-Z]+)/g, '{$1}');
    const input = jsonSchema(op.input);
    const properties = (input.properties ?? {}) as Record<string, unknown>;
    const required = (input.required ?? []) as string[];
    const inPath = (name: string) => op.path.includes(':' + name);
    const parameters = Object.entries(properties)
      .filter(([name]) => op.method === 'GET' || inPath(name))
      .map(([name, schema]) => ({
        name,
        in: inPath(name) ? 'path' : 'query',
        required: inPath(name) || required.includes(name),
        schema,
      }));
    // Path parameters travel only in the path; a body that would be empty is omitted.
    const bodyProperties = Object.fromEntries(
      Object.entries(properties).filter(([name]) => !inPath(name)),
    );
    const body = {
      ...input,
      properties: bodyProperties,
      required: required.filter((name) => !inPath(name)),
    };
    paths[path] = {
      ...(paths[path] as object),
      [op.method.toLowerCase()]: {
        operationId: id,
        description: op.description,
        security: [{ bearer: [] }],
        parameters,
        ...(op.method === 'POST' && Object.keys(bodyProperties).length
          ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } }
          : {}),
        responses: {
          '200': {
            description: 'Success',
            content: isBinaryOperation(id)
              ? { 'image/webp': { schema: { type: 'string', format: 'binary' } } }
              : { 'application/json': { schema: jsonSchema(op.output) } },
          },
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Media Ingest API', version: RELEASE_VERSION },
    paths,
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  };
}
