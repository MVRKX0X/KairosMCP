import { z } from 'zod';
import type { FirmContext } from './lib/context.js';
import { runToolCall } from './pipeline.js';
import { allTools } from './tools/registry.js';
import { RESOURCE_LIST, readResource } from './resources/index.js';
import { PROMPTS, getPrompt } from './prompts/index.js';
import { withFirmRead } from './db/pool.js';

/**
 * Minimal MCP-over-streamable-HTTP JSON-RPC 2.0 dispatcher (spec 2.1). One
 * stateless endpoint; each request carries its own bearer key.
 *
 * Supported methods: initialize, ping, tools/list, tools/call,
 * resources/list, resources/read, prompts/list, prompts/get,
 * notifications/initialized.
 */
export const PROTOCOL_VERSION = '2025-06-18';
export const SERVER_INFO = { name: 'kairos-partner-mcp', version: '0.1.0' };

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const rpcResult = (id: string | number | null | undefined, result: unknown) =>
  ({ jsonrpc: '2.0', id: id ?? null, result });

const rpcError = (id: string | number | null | undefined, code: number, message: string, data?: unknown) =>
  ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function jsonSchemaFromZod(schema: z.ZodTypeAny): Record<string, unknown> {
  // The official SDK's list handler expects JSON Schema. We generate a
  // permissive object schema from the zod def, since tools validate inputs
  // themselves with zod anyway.
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(shape)) {
      properties[key] = describeZod(value);
      if (!value.isOptional()) required.push(key);
    }
    return { type: 'object', properties, required, additionalProperties: false };
  }
  return { type: 'object', additionalProperties: false };
}

function describeZod(v: z.ZodTypeAny): Record<string, unknown> {
  if (v instanceof z.ZodString) return { type: 'string' };
  if (v instanceof z.ZodNumber) return { type: 'number' };
  if (v instanceof z.ZodBoolean) return { type: 'boolean' };
  if (v instanceof z.ZodEnum) return { type: 'string', enum: v.options as string[] };
  if (v instanceof z.ZodArray) return { type: 'array', items: describeZod(v.element) };
  if (v instanceof z.ZodOptional) return describeZod(v.unwrap() as z.ZodTypeAny);
  if (v instanceof z.ZodDefault) return describeZod((v as unknown as { _def: { innerType: z.ZodTypeAny } })._def.innerType);
  if (v instanceof z.ZodNullable) return { anyOf: [describeZod(v.unwrap() as z.ZodTypeAny), { type: 'null' }] };
  if (v instanceof z.ZodUnion) return { anyOf: (v.options as z.ZodTypeAny[]).map(describeZod) };
  if (v instanceof z.ZodLiteral) return { const: v.value };
  if (v instanceof z.ZodRecord) return { type: 'object' };
  return {};
}

export interface DispatchResult {
  status: number;
  payload: unknown;
  headers: Record<string, string>;
}

export async function dispatch(
  ctx: FirmContext,
  body: unknown,
): Promise<DispatchResult> {
  // Batch support: MCP allows arrays.
  if (Array.isArray(body)) {
    const replies = [];
    const headers: Record<string, string> = {};
    let status: number | null = null;
    for (const item of body) {
      const hints: HttpHints = { headers: {} };
      const r = await dispatchOne(ctx, item as JsonRpcRequest, hints);
      if (hints.status !== undefined) status = hints.status;
      Object.assign(headers, hints.headers);
      if (r !== null) replies.push(r);
    }
    return { status: status ?? (replies.length > 0 ? 200 : 202), payload: replies, headers };
  }
  const hints: HttpHints = { headers: {} };
  const single = await dispatchOne(ctx, body as JsonRpcRequest, hints);
  if (single === null) return { status: 202, payload: null, headers: hints.headers };
  return { status: hints.status ?? 200, payload: single, headers: hints.headers };
}

/** Out-of-band HTTP signals from a JSON-RPC call (e.g. a 429 with Retry-After). */
interface HttpHints {
  status?: number;
  headers: Record<string, string>;
}

async function dispatchOne(ctx: FirmContext, req: JsonRpcRequest, hints: HttpHints): Promise<unknown | null> {
  if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
    return rpcError(req?.id ?? null, INVALID_REQUEST, 'invalid request');
  }
  const { id, method, params } = req;

  // Notifications have no id and expect no reply.
  const isNotification = id === undefined;
  if (method === 'notifications/initialized') return null;

  switch (method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
      });
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list': {
      const tools = allTools().map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: jsonSchemaFromZod(t.inputSchema),
      }));
      return rpcResult(id, { tools });
    }
    case 'tools/call': {
      const name = typeof params?.name === 'string' ? params.name : '';
      const args = params?.arguments ?? {};
      if (!name) return rpcError(id, INVALID_PARAMS, 'name required');
      const outcome = await runToolCall(ctx, name, args);
      if (!outcome.ok) {
        const err = (outcome.body as { error?: { code?: string; message?: string; retry_after?: unknown } }).error;
        const text = `Error (${err?.code ?? 'error'}): ${err?.message ?? 'failed'}`;
        if (outcome.status === 429) {
          // Spec 7.3: Retry-After on every 429, as a real HTTP header, with
          // the JSON-RPC body kept MCP-shaped (isError) for clients.
          hints.status = 429;
          hints.headers['Retry-After'] = String(typeof err?.retry_after === 'number' ? err.retry_after : 60);
        }
        return rpcResult(id, {
          content: [{ type: 'text', text }],
          isError: true,
        });
      }
      const body = outcome.body as { data?: unknown; summary?: string };
      return rpcResult(id, {
        content: [{ type: 'text', text: body.summary ?? 'ok' }],
        structuredContent: body,
        isError: false,
      });
    }
    case 'resources/list':
      return rpcResult(id, { resources: RESOURCE_LIST });
    case 'resources/read': {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      const found = await withFirmRead(ctx.firmId, async (client) => readResource(ctx, client, uri));
      if (!found) return rpcError(id, INVALID_PARAMS, 'unknown resource');
      return rpcResult(id, { contents: [{ uri, mimeType: found.mimeType, text: found.text }] });
    }
    case 'prompts/list':
      return rpcResult(id, {
        prompts: PROMPTS.map((p) => ({
          name: p.name,
          description: p.description,
          arguments: p.arguments,
        })),
      });
    case 'prompts/get': {
      const name = typeof params?.name === 'string' ? params.name : '';
      const prompt = getPrompt(name);
      if (!prompt) return rpcError(id, INVALID_PARAMS, 'unknown prompt');
      return rpcResult(id, {
        description: prompt.description,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: prompt.template },
          },
        ],
      });
    }
    default:
      if (isNotification) return null;
      return rpcError(id, METHOD_NOT_FOUND, `unknown method: ${method}`);
  }
}
