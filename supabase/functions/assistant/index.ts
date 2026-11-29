// Builder in-app assistant: chats with Google Gemini and lets it manage the
// signed-in user's tasks and daily checklist through function calling.
//
// Secrets (set with `supabase secrets set`, never in the frontend or git):
//   GEMINI_API_KEY  – required
//   GEMINI_MODEL    – optional, defaults to DEFAULT_MODEL below
//
// Every database call runs with the caller's own JWT, so RLS applies exactly
// as it does in the app.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { corsHeaders } from '../_shared/google.ts'
import { TOOL_DEFS, describeNow, loadUserInfo, newToolCtx, runTool } from '../_shared/crmTools.ts'

const DEFAULT_MODEL = 'gemini-3.8-flash'
const MAX_TOOL_ROUNDS = 6
const MAX_HISTORY = 40

// ---------- Gemini wire types (generateContent) ----------

interface FunctionCall {
  id?: string
  name: string
  args?: Record<string, unknown>
}
interface Part {
  text?: string
  functionCall?: FunctionCall
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> }
  thoughtSignature?: string
  thought?: boolean
  [key: string]: unknown
}
interface Content {
  role: 'user' | 'model'
  parts: Part[]
}

const functionDeclarations = TOOL_DEFS.map(({ name, description, parameters }) => ({ name, description, parameters }))

/** The delete was proposed (confirmed=false) in an earlier turn, and the user has replied since. */
function deleteWasProposed(history: Content[], taskId: string): boolean {
  let lastUserText = -1
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'user' && history[i].parts.some((p) => typeof p.text === 'string')) {
      lastUserText = i
      break
    }
  }
  if (lastUserText < 0) return false
  for (let i = lastUserText - 1; i >= 0; i--) {
    for (const p of history[i].parts) {
      const r = p.functionResponse
      if (r?.name === 'delete_task' && r.response?.needs_confirmation && r.response?.task_id === taskId) return true
    }
  }
  return false
}

async function callGemini(apiKey: string, model: string, systemText: string, contents: Content[]) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents,
        tools: [{ functionDeclarations }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      }),
    }
  )
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg = body?.error?.message ?? res.statusText
    throw new Error(`Gemini error (${res.status}): ${msg}`)
  }
  const candidate = body?.candidates?.[0]
  const content = candidate?.content as Content | undefined
  if (!content?.parts?.length) {
    const reason = candidate?.finishReason ?? body?.promptFeedback?.blockReason ?? 'empty response'
    throw new Error(`Gemini returned no answer (${reason}).`)
  }
  return { ...content, role: 'model' as const }
}

function systemPrompt(now: string) {
  return [
    'You are the assistant inside "Builder", a personal CRM. You help the user add, review and manage their tasks and daily checklist by calling the tools provided.',
    now,
    'Resolve relative dates ("tomorrow", "next Friday", "this week" = today through the coming Sunday) yourself, in the user\'s timezone.',
    'When the user gives a time, set scheduled_at as local YYYY-MM-DDTHH:MM. When they give only a day, set due_date.',
    'To change, complete or delete a task the user refers to by name, first call list_tasks with a search term to get its id. If several tasks match, ask which one. For checklist items, call get_daily_checklist first.',
    'Deleting needs confirmation: call delete_task with confirmed=false, ask "Delete <title>?", and only call it with confirmed=true after the user agrees in a later message.',
    'Never invent tasks or ids. Replies may be read aloud, so keep them short and conversational: one to three sentences, no markdown tables, no ids. Mention dates naturally ("tomorrow at 10am").',
  ].join('\n')
}

function sanitizeHistory(raw: unknown): Content[] {
  if (!Array.isArray(raw)) return []
  const out: Content[] = []
  for (const c of raw) {
    if (!c || (c.role !== 'user' && c.role !== 'model') || !Array.isArray(c.parts)) continue
    out.push({ role: c.role, parts: c.parts })
  }
  // Keep the tail, but start on a user text turn so call/response pairs stay intact.
  const tail = out.slice(-MAX_HISTORY)
  const start = tail.findIndex((c) => c.role === 'user' && c.parts.some((p) => typeof p.text === 'string'))
  return start >= 0 ? tail.slice(start) : []
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  try {
    const apiKey = Deno.env.get('GEMINI_API_KEY')
    if (!apiKey) return json({ error: 'The assistant is not set up yet: GEMINI_API_KEY secret is missing.' }, 500)
    const model = Deno.env.get('GEMINI_MODEL') || DEFAULT_MODEL

    const authHeader = req.headers.get('Authorization')
    if (!authHeader) return json({ error: 'Missing authorization' }, 401)

    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false },
    })
    const { data: { user }, error: authError } = await db.auth.getUser()
    if (authError || !user) return json({ error: 'Unauthorized' }, 401)

    const body = await req.json().catch(() => ({}))
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!message) return json({ error: 'Message is empty.' }, 400)
    if (message.length > 4000) return json({ error: 'Message is too long.' }, 400)

    const info = await loadUserInfo(db, user.id, body.timezone)
    const history = sanitizeHistory(body.history)
    history.push({ role: 'user', parts: [{ text: message }] })

    const ctx = newToolCtx(db, info, (taskId) => deleteWasProposed(history, taskId))
    const system = systemPrompt(describeNow(info))

    let reply = ''
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      // Keep the model's content exactly as returned (thought signatures included).
      const modelContent = await callGemini(apiKey, model, system, history)
      history.push(modelContent)

      const calls = modelContent.parts.filter((p) => p.functionCall).map((p) => p.functionCall!)
      if (!calls.length || round === MAX_TOOL_ROUNDS) {
        reply = modelContent.parts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text)
          .join('')
          .trim()
        break
      }

      const responses: Part[] = []
      for (const call of calls) {
        let response: Record<string, unknown>
        try {
          response = await runTool(ctx, call.name, call.args ?? {})
        } catch (err) {
          response = { error: err instanceof Error ? err.message : String(err) }
        }
        responses.push({
          functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response },
        })
      }
      history.push({ role: 'user', parts: responses })
    }

    return json({
      reply: reply || 'Done.',
      history,
      changed: ctx.changed,
      completed: ctx.completed,
    })
  } catch (err) {
    console.error('[assistant]', err)
    return json({ error: err instanceof Error ? err.message : 'Assistant failed' }, 500)
  }
})
