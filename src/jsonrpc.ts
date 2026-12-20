import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  JSONRPCMessageSchema,
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { scopeAllows, type FirmContext } from './lib/context.js';
import { runToolCall } from './pipeline.js';
import { allTools, getTool } from './tools/registry.js';
import { RESOURCE_LIST, RULE_TEMPLATE, KPI_DEFINITIONS, TOOL_GUIDE } from './resources/index.js';
import { PROMPTS, getPrompt } from './prompts/index.js';
import { withFirmWrite, writePool } from './db/pool.js';
import { writeAudit } from './db/audit.js';
import { isKilled } from './lib/killSwitch.js';

export interface DispatchResult {
  status: number;
  payload: unknown;
  headers: Record<string, string>;
}

// Stateless HTTP POST. One SDK Server per request; never share the auth context
// between callers. Express owns authentication and the HTTP error headers.
export async function dispatch(ctx: FirmContext, body: unknown): Promise<DispatchResult> {
  const headers: Record<string, string> = {};
  let status = 200;
  const invalid = {
    status: 400,
    headers,
    payload: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } },
  };
  const parsed = JSONRPCMessageSchema.safeParse(body);
  if (!parsed.success || !('method' in parsed.data)) return invalid;
  const req = parsed.data;
  if (!('id' in req))
    return req.method.startsWith('notifications/') ? { status: 202, headers, payload: null } : invalid;
  if (typeof req.id === 'string' && req.id.length > 128) return invalid;
  const enabled = (name: string) => {
    const tool = getTool(name);
    return (
      !!tool &&
      scopeAllows(ctx, name, tool.scopeGroups) &&
      (tool.tier !== 'P' || ctx.allowProposals) &&
      (tool.tier !== 'L' || ctx.allowActions)
    );
  };
  const resourceTool = (uri: string) =>
    uri === 'kairos://approvals/pending'
      ? 'list_proposals'
      : uri.startsWith('kairos://docs/rules/')
        ? 'get_rules_summary'
        : 'get_firm_profile';
  const server = new Server(
    { name: 'kairos-partner-mcp', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  let audited = false;
  const audit = async (outcome: 'ok' | 'denied' | 'error') => {
    await withFirmWrite(ctx.firmId, (c) =>
      writeAudit(c, ctx, {
        kind: 'tool_call',
        tool: [
          'initialize',
          'ping',
          'resources/list',
          'resources/read',
          'resources/templates/list',
          'prompts/list',
          'prompts/get',
          'tools/list',
        ].includes(req.method)
          ? req.method
          : 'unknown',
        tier: 'R',
        outcome,
      }),
    );
    audited = true;
  };
  if (await isKilled(writePool, ['firm:' + ctx.firmId, 'key:' + ctx.keyId])) {
    await audit('denied');
    return {
      ...invalid,
      status: 503,
      payload: { jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'temporarily unavailable' } },
    };
  }
  const invoke = async (name: string, input: unknown) => {
    const out = await runToolCall(ctx, name, input);
    audited = true;
    status = out.status;
    const error = out.body.error as { retry_after?: number; code: string; message: string } | undefined;
    if (status === 429) headers['Retry-After'] = String(error?.retry_after ?? 60);
    return {
      content: [
        { type: 'text' as const, text: error ? error.code + ': ' + error.message : String(out.body.summary) },
      ],
      structuredContent: out.body,
      isError: !out.ok,
    };
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: allTools()
      .filter((t) => enabled(t.name))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: zodToJsonSchema(t.inputSchema, { $refStrategy: 'none' }) as { type: 'object' },
      })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) =>
    invoke(params.name, params.arguments ?? {}),
  );
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: RESOURCE_LIST.filter((r) => enabled(resourceTool(r.uri))),
  }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: enabled('get_rules_summary') ? [RULE_TEMPLATE] : [],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
    const match = /^kairos:\/\/docs\/rules\/(tir_[a-z2-7]{20})$/.exec(uri);
    if (!match && !RESOURCE_LIST.some((r) => r.uri === uri))
      throw new McpError(ErrorCode.InvalidParams, 'unknown resource');
    const name = resourceTool(uri);
    const result = await invoke(
      name,
      match ? { tier_id: match[1] } : name === 'list_proposals' ? { state: 'pending', limit: 20 } : {},
    );
    if (result.isError) throw new McpError(ErrorCode.InvalidParams, 'resource unavailable');
    const doc = uri.endsWith('/tool-guide')
      ? TOOL_GUIDE
      : uri.endsWith('/kpi-definitions')
        ? KPI_DEFINITIONS
        : null;
    const value = result.structuredContent.data as Record<string, unknown>;
    if (uri === 'kairos://firm/profile') {
      value.tool_tiers = { R: 'Read', L: 'Internal staff action', P: 'Requires human approval' };
      if (enabled('list_tiers')) {
        const tiers = await invoke('list_tiers', {});
        if (tiers.isError) throw new McpError(ErrorCode.InternalError, 'tiers unavailable');
        value.tiers = (tiers.structuredContent.data as Record<string, unknown>).tiers;
      }
    }
    return {
      contents: [
        { uri, mimeType: doc ? 'text/markdown' : 'application/json', text: doc ?? JSON.stringify(value) },
      ],
    };
  });
  const promptAllowed = () =>
    enabled('get_kpi_summary') ||
    enabled('list_breaches') ||
    enabled('list_reward_requests') ||
    enabled('get_conversion_funnel');
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: promptAllowed()
      ? PROMPTS.map((p) => ({ name: p.name, description: p.description, arguments: p.arguments }))
      : [],
  }));
  server.setRequestHandler(GetPromptRequestSchema, async ({ params }) => {
    const p = getPrompt(params.name);
    if (!p || !promptAllowed()) throw new McpError(ErrorCode.InvalidParams, 'prompt unavailable');
    return {
      description: p.description,
      messages: [
        {
          role: 'user' as const,
          content: { type: 'text' as const, text: "For the firm's operations team. " + p.template },
        },
      ],
    };
  });
  const [peer, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  try {
    const response = new Promise<unknown>((resolve, reject) => {
      peer.onmessage = resolve;
      peer.onerror = reject;
    });
    await peer.start();
    await peer.send(req);
    const payload = await response;
    if (!audited) await audit((payload as { error?: unknown }).error ? 'denied' : 'ok');
    if (Buffer.byteLength(JSON.stringify(payload)) > 256 * 1024) return { ...invalid, status: 500 };
    return { headers, payload, status };
  } finally {
    await server.close();
  }
}
