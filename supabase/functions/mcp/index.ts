// Builder CRM as a remote MCP server, so the Gemini app (Settings → Connected
// Apps → Add a custom app) can read and manage tasks and the daily checklist.
//
// Transport: stateless Streamable HTTP. Each POST carries one JSON-RPC message
// (or a batch) and gets a plain application/json reply; GET/DELETE → 405.
// Auth: Supabase Auth's OAuth 2.1 server issues normal user JWTs; this function
// checks them and runs every query with that token, so RLS applies.
// Deploy with --no-verify-jwt so unauthenticated discovery can reach the 401
// that points clients at the OAuth metadata.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  TOOL_DEFS,
  describeNow,
  loadUserInfo,
  newToolCtx,
  pushGoogleSync,
  runTool,
  type ToolCtx,
  type UserInfo,
} from '../_shared/crmTools.ts'

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined

const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']
const DEFAULT_VERSION = '2025-06-18'
const SERVER_INFO = { name: 'builder-crm', title: 'Builder CRM', version: '1.0.0' }

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const RESOURCE = `${SUPABASE_URL}/functions/v1/mcp`
const METADATA_URL = `${RESOURCE}/.well-known/oauth-protected-resource`

const baseHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Expose-Headers': 'www-authenticate, mcp-session-id',
}

function respond(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { ...baseHeaders, ...(body === null ? {} : { 'Content-Type': 'application/json' }), ...extra },
  })
}

function unauthorized(description: string, tokenSent: boolean) {
  // RFC 6750 §3.1: no error code when the request had no credentials at all.
  const challenge = tokenSent
    ? `Bearer resource_metadata="${METADATA_URL}", scope="openid email profile", error="invalid_token", error_description="${description}"`
    : `Bearer resource_metadata="${METADATA_URL}", scope="openid email profile"`
  return respond({ error: tokenSent ? 'invalid_token' : 'unauthorized', error_description: description }, 401, {
    'WWW-Authenticate': challenge,
  })
}

// ---------- JSON-RPC ----------

interface RpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const rpcResult = (id: RpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id, result })
const rpcError = (id: RpcMessage['id'], code: number, message: string, data?: unknown) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
})

function instructions(info: UserInfo) {
  return [
    'Tools for the user\'s Builder CRM: tasks (list, create, update, complete, delete) and the daily checklist (see what is left, tick items off, add items).',
    describeNow(info),
    'Resolve relative dates yourself in the user\'s timezone. To act on a task or checklist item by name, list first to get its id; if several match, ask which one.',
    'Before deleting, confirm with the user, then call delete_task with confirmed=true.',
  ].join(' ')
}

function toolList() {
  return TOOL_DEFS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.parameters,
    annotations: {
      title: t.title,
      readOnlyHint: !!t.readOnly,
      destructiveHint: !!t.destructive,
      openWorldHint: false,
    },
  }))
}

function negotiate(requested: unknown): string {
  return typeof requested === 'string' && SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION
}

async function handle(msg: RpcMessage, ctx: ToolCtx, info: UserInfo): Promise<object | null> {
  const isNotification = msg.id === undefined
  if (!msg.method || typeof msg.method !== 'string') {
    return isNotification ? null : rpcError(msg.id, -32600, 'Invalid request')
  }
  if (isNotification || msg.method.startsWith('notifications/')) return null

  const params = msg.params ?? {}
  switch (msg.method) {
    case 'initialize':
      return rpcResult(msg.id, {
        protocolVersion: negotiate(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: instructions(info),
      })

    case 'server/discover':
      return rpcResult(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS[0],
        supportedProtocolVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: instructions(info),
      })

    case 'ping':
      return rpcResult(msg.id, {})

    case 'tools/list':
      return rpcResult(msg.id, { tools: toolList() })

    case 'tools/call': {
      const name = params.name
      if (typeof name !== 'string' || !TOOL_DEFS.some((t) => t.name === name)) {
        return rpcError(msg.id, -32602, `Unknown tool: ${String(name)}`)
      }
      const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>
      try {
        const result = await runTool(ctx, name, args)
        return rpcResult(msg.id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        })
      } catch (err) {
        return rpcResult(msg.id, {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        })
      }
    }

    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`)
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url)

  if (req.method === 'OPTIONS') return new Response('ok', { headers: baseHeaders })

  // RFC 9728 protected resource metadata (both the .well-known and the Supabase-guide path).
  if (url.pathname.endsWith('/oauth-protected-resource')) {
    return respond({
      resource: RESOURCE,
      authorization_servers: [`${SUPABASE_URL}/auth/v1`],
      bearer_methods_supported: ['header'],
      scopes_supported: ['openid', 'email', 'profile'],
      resource_name: 'Builder CRM',
    })
  }

  const auth = req.headers.get('Authorization') ?? ''
  const token = auth.match(/^Bearer\s+(.+)$/i)?.[1]
  // Request shape only (never the token), to debug client discovery.
  console.log('[mcp] request', JSON.stringify({
    method: req.method,
    path: url.pathname,
    hasToken: !!token,
    accept: req.headers.get('accept'),
    protocol: req.headers.get('mcp-protocol-version'),
    origin: req.headers.get('origin'),
    ua: req.headers.get('user-agent'),
  }))

  // Any unauthenticated request (GET probes included) gets the OAuth challenge.
  if (!token) return unauthorized('Missing bearer token', false)

  if (req.method !== 'POST') {
    return respond({ error: 'Method not allowed' }, 405, { Allow: 'POST' })
  }

  const db = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
  })
  const { data: { user }, error: authError } = await db.auth.getUser(token)
  if (authError || !user) return unauthorized('Token is invalid or expired', true)

  const headerVersion = req.headers.get('MCP-Protocol-Version')
  if (headerVersion && !SUPPORTED_VERSIONS.includes(headerVersion)) {
    return respond(rpcError(null, -32022, `Unsupported protocol version ${headerVersion}`, { supported: SUPPORTED_VERSIONS }), 400)
  }

  let payload: unknown
  try {
    payload = await req.json()
  } catch {
    return respond(rpcError(null, -32700, 'Parse error'), 400)
  }

  try {
    const info = await loadUserInfo(db, user.id)
    // Gemini asks the user before write actions, and delete_task needs confirmed=true.
    const ctx = newToolCtx(db, info, () => true)

    const messages = (Array.isArray(payload) ? payload : [payload]) as RpcMessage[]
    const replies: object[] = []
    for (const m of messages) {
      const r = await handle(m ?? {}, ctx, info)
      if (r) replies.push(r)
    }

    if (ctx.changed) {
      const push = pushGoogleSync(`Bearer ${token}`, info)
      if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(push)
      else await push
    }

    if (!replies.length) return respond(null, 202)
    return respond(Array.isArray(payload) ? replies : replies[0])
  } catch (err) {
    console.error('[mcp]', err)
    const id = !Array.isArray(payload) ? (payload as RpcMessage)?.id ?? null : null
    return respond(rpcError(id, -32603, err instanceof Error ? err.message : 'Internal error'), 500)
  }
})
