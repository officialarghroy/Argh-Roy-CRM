// CRM tools shared by the in-app assistant (Gemini function calling) and the
// MCP connector (Gemini app custom app). Every call uses a Supabase client
// that carries the signed-in user's JWT, so RLS applies as in the app.
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

export const TASK_STATUSES = ['todo', 'in_progress', 'review', 'done', 'scheduled'] as const
type TaskStatus = (typeof TASK_STATUSES)[number]

const CHECKLIST_TZ = 'Asia/Kolkata'
const CHECKLIST_RESET_HOURS = 3

// ---------- Tool definitions (JSON Schema, valid for Gemini and MCP) ----------

export interface ToolDef {
  name: string
  title: string
  description: string
  parameters: Record<string, unknown>
  readOnly?: boolean
  destructive?: boolean
}

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'list_tasks',
    title: 'List tasks',
    readOnly: true,
    description:
      'List the user\'s CRM tasks. Use for "what are my tasks today", "what\'s due this week", "what\'s overdue", or to find a task\'s id before changing it. Completed tasks are left out unless status is "done" or "any". Dates are in the user\'s timezone; the result includes today\'s date.',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: [...TASK_STATUSES, 'open', 'any'],
          description: '"open" (default) means everything not done. "any" includes done tasks.',
        },
        from_date: { type: 'string', description: 'Start of date range, YYYY-MM-DD (inclusive). Matches due date or scheduled time.' },
        to_date: { type: 'string', description: 'End of date range, YYYY-MM-DD (inclusive).' },
        project_id: { type: 'string', description: 'Only tasks in this project (id from list_projects).' },
        search: { type: 'string', description: 'Case-insensitive text to match in the task title, e.g. "bank".' },
        overdue_only: { type: 'boolean', description: 'Only open tasks whose due date or scheduled time has passed.' },
      },
    },
  },
  {
    name: 'create_task',
    title: 'Create task',
    description: 'Create a new CRM task for the user.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short task title, e.g. "Call the bank".' },
        due_date: { type: 'string', description: 'Due date YYYY-MM-DD, when the user gives a day but no time.' },
        scheduled_at: {
          type: 'string',
          description: 'Local date and time YYYY-MM-DDTHH:MM in the user\'s timezone, when the user gives a time ("tomorrow at 10").',
        },
        duration_minutes: { type: 'integer', description: 'Length of the time block. Default 30.' },
        project_id: { type: 'string', description: 'Project id from list_projects, when the user names a project.' },
        description: { type: 'string', description: 'Optional notes.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_task',
    title: 'Update task',
    description: 'Change an existing task. Only pass the fields that change. Pass an empty string to clear a date or project.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string', enum: [...TASK_STATUSES] },
        due_date: { type: 'string', description: 'YYYY-MM-DD, or "" to clear.' },
        scheduled_at: { type: 'string', description: 'Local YYYY-MM-DDTHH:MM in the user\'s timezone, or "" to clear.' },
        duration_minutes: { type: 'integer' },
        project_id: { type: 'string', description: 'Project id, or "" to remove from its project.' },
        description: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'complete_task',
    title: 'Complete task',
    description: 'Mark a CRM task as done.',
    parameters: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
    },
  },
  {
    name: 'delete_task',
    title: 'Delete task',
    destructive: true,
    description:
      'Move a task to the trash. ALWAYS call first with confirmed=false; this returns the task so you can ask the user "Delete <title>?". Only after the user says yes, call again with confirmed=true.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        confirmed: { type: 'boolean' },
      },
      required: ['task_id', 'confirmed'],
    },
  },
  {
    name: 'list_projects',
    title: 'List projects',
    readOnly: true,
    description: 'List the user\'s active CRM projects with their ids.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_daily_checklist',
    title: 'Get daily checklist',
    readOnly: true,
    description:
      'Get the user\'s daily checklist and which items are done or still left. Defaults to today\'s checklist (the checklist day resets at 3am India time).',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Checklist day YYYY-MM-DD. Omit for today.' },
      },
    },
  },
  {
    name: 'set_checklist_item',
    title: 'Tick checklist item',
    description: 'Tick off (or untick) a daily checklist item. Get the item id from get_daily_checklist.',
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        completed: { type: 'boolean', description: 'true to tick it off (default), false to untick.' },
      },
      required: ['item_id'],
    },
  },
  {
    name: 'add_checklist_item',
    title: 'Add checklist item',
    description: 'Add a one-off item to a daily checklist (today by default).',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        date: { type: 'string', description: 'Checklist day YYYY-MM-DD. Omit for today.' },
      },
      required: ['title'],
    },
  },
]

// ---------- Timezone helpers ----------

function tzOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return asUtc - Math.floor(utcMs / 1000) * 1000
}

/** "2026-11-30T10:00" in `timeZone` → UTC ISO string. */
export function localToUtcIso(local: string, timeZone: string): string {
  const m = local.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?/)
  if (!m) throw new Error(`Invalid date/time "${local}". Use YYYY-MM-DDTHH:MM.`)
  // Already has an explicit offset / Z → trust it.
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(local.trim().slice(10))) return new Date(local).toISOString()
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0))
  let ts = guess - tzOffsetMs(guess, timeZone)
  ts = guess - tzOffsetMs(ts, timeZone) // second pass settles DST edges
  return new Date(ts).toISOString()
}

export function utcToLocal(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(iso))
  const get = (t: string) => parts.find((p) => p.type === t)?.value
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

export function localToday(timeZone: string): string {
  return utcToLocal(new Date().toISOString(), timeZone).slice(0, 10)
}

/** Mirrors getChecklistDateString in src/lib/checklistDay.ts. */
export function checklistToday(): string {
  return utcToLocal(new Date(Date.now() - CHECKLIST_RESET_HOURS * 3600_000).toISOString(), CHECKLIST_TZ).slice(0, 10)
}

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

const YMD = /^\d{4}-\d{2}-\d{2}$/

// ---------- User context ----------

export interface UserInfo {
  userId: string
  displayName: string | null
  timeZone: string
  googleSyncEnabled: boolean
}

export async function loadUserInfo(db: SupabaseClient, userId: string, fallbackTz?: unknown): Promise<UserInfo> {
  const { data: profile } = await db
    .from('profiles')
    .select('display_name, timezone, google_sync_enabled')
    .eq('id', userId)
    .maybeSingle()
  const timeZone = isValidTimeZone(profile?.timezone)
    ? profile!.timezone
    : isValidTimeZone(fallbackTz) ? fallbackTz : 'UTC'
  return {
    userId,
    displayName: profile?.display_name ?? null,
    timeZone,
    googleSyncEnabled: profile?.google_sync_enabled ?? false,
  }
}

/** Short paragraph of "now" facts for model instructions. */
export function describeNow(info: UserInfo): string {
  const now = new Date()
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: info.timeZone, weekday: 'long' }).format(now)
  return [
    info.displayName ? `The user's name is ${info.displayName}.` : '',
    `Today is ${weekday}, ${localToday(info.timeZone)}. Current local time is ${utcToLocal(now.toISOString(), info.timeZone).slice(11)}. The user's timezone is ${info.timeZone}.`,
    `Today's daily checklist is for ${checklistToday()}.`,
  ].filter(Boolean).join(' ')
}

// ---------- Tool execution ----------

export interface ToolCtx {
  db: SupabaseClient
  info: UserInfo
  /** Decides whether a delete_task call with confirmed=true may run. */
  allowDelete: (taskId: string) => boolean
  changed: boolean
  completed: boolean
}

export function newToolCtx(db: SupabaseClient, info: UserInfo, allowDelete: (taskId: string) => boolean): ToolCtx {
  return { db, info, allowDelete, changed: false, completed: false }
}

interface TaskRow {
  id: string
  title: string
  status: TaskStatus
  due_date: string | null
  scheduled_at: string | null
  duration_minutes: number | null
  completed_at: string | null
  project_id: string | null
  description: string | null
  project?: { id: string; name: string } | null
}

const TASK_COLUMNS =
  'id, title, status, due_date, scheduled_at, duration_minutes, completed_at, project_id, description, project:projects(id, name)'

function presentTask(t: TaskRow, tz: string) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    due_date: t.due_date,
    scheduled_local: t.scheduled_at ? utcToLocal(t.scheduled_at, tz) : null,
    duration_minutes: t.duration_minutes,
    project: t.project?.name ?? null,
    project_id: t.project_id,
    notes: t.description || undefined,
  }
}

async function logActivity(ctx: ToolCtx, entityType: string, entityId: string, action: string, snapshot?: Record<string, unknown>) {
  await ctx.db.rpc('log_activity', {
    p_entity_type: entityType,
    p_entity_id: entityId,
    p_action: action,
    p_snapshot: snapshot ?? null,
  })
}

async function getTask(ctx: ToolCtx, id: string): Promise<TaskRow> {
  const { data, error } = await ctx.db.from('tasks').select(TASK_COLUMNS).eq('id', id).is('deleted_at', null).maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new Error('Task not found. Call list_tasks to look up the right id.')
  return data as unknown as TaskRow
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

async function completeTask(ctx: ToolCtx, task: TaskRow) {
  const completedAt = new Date().toISOString()
  const { error } = await ctx.db.from('tasks').update({ status: 'done', completed_at: completedAt }).eq('id', task.id)
  if (error) throw new Error(error.message)
  await ctx.db.from('task_completions').insert({ user_id: ctx.info.userId, task_id: task.id, completed_at: completedAt })
  await logActivity(ctx, 'task', task.id, 'completed', { title: task.title })
  ctx.changed = true
  ctx.completed = true
}

async function loadChecklist(ctx: ToolCtx, date: string) {
  // Make sure today's recurring items exist, same as opening the checklist in the app.
  const withMode = await ctx.db.rpc('generate_daily_checklist', { p_date: date, p_mode: 'daily' })
  if (withMode.error) await ctx.db.rpc('generate_daily_checklist', { p_date: date })

  const base = () =>
    ctx.db
      .from('daily_checklist_items')
      .select('id, title, completed, scheduled_at, position')
      .eq('date', date)
      .is('deleted_at', null)
      .order('position')
  let res = await base().eq('mode', 'daily')
  if (res.error) res = await base()
  if (res.error) throw new Error(res.error.message)
  return (res.data ?? []) as { id: string; title: string; completed: boolean; scheduled_at: string | null; position: number }[]
}

export async function runTool(ctx: ToolCtx, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tz = ctx.info.timeZone

  switch (name) {
    case 'list_projects': {
      const { data, error } = await ctx.db
        .from('projects')
        .select('id, name')
        .is('deleted_at', null)
        .is('archived_at', null)
        .order('name')
      if (error) throw new Error(error.message)
      return { projects: data ?? [] }
    }

    case 'list_tasks': {
      const status = str(args.status) ?? 'open'
      let q = ctx.db
        .from('tasks')
        .select(TASK_COLUMNS)
        .is('deleted_at', null)
        .is('archived_at', null)
        .eq('is_recurring_template', false)
        .order('scheduled_at', { ascending: true, nullsFirst: false })
        .order('due_date', { ascending: true, nullsFirst: false })
        .limit(60)

      if (status === 'open') q = q.neq('status', 'done')
      else if (status !== 'any') q = q.eq('status', status)

      const projectId = str(args.project_id)
      if (projectId) q = q.eq('project_id', projectId)
      const search = str(args.search)?.trim()
      if (search) q = q.ilike('title', `%${search.replace(/[%_,()]/g, ' ')}%`)

      let from = str(args.from_date) || undefined
      let to = str(args.to_date) || undefined
      if (args.overdue_only) {
        q = q.neq('status', 'done').or(`due_date.lt.${localToday(tz)},scheduled_at.lt.${new Date().toISOString()}`)
        from = to = undefined
      }
      if (from || to) {
        if ((from && !YMD.test(from)) || (to && !YMD.test(to))) throw new Error('Dates must be YYYY-MM-DD.')
        const dueParts: string[] = []
        const schedParts: string[] = []
        if (from) {
          dueParts.push(`due_date.gte.${from}`)
          schedParts.push(`scheduled_at.gte.${localToUtcIso(from, tz)}`)
        }
        if (to) {
          dueParts.push(`due_date.lte.${to}`)
          schedParts.push(`scheduled_at.lt.${localToUtcIso(addDays(to, 1), tz)}`)
        }
        q = q.or(`and(${dueParts.join(',')}),and(${schedParts.join(',')})`)
      }

      const { data, error } = await q
      if (error) throw new Error(error.message)
      const tasks = (data ?? []) as unknown as TaskRow[]
      return { today: localToday(tz), timezone: tz, count: tasks.length, tasks: tasks.map((t) => presentTask(t, tz)) }
    }

    case 'create_task': {
      const title = str(args.title)?.trim()
      if (!title) throw new Error('A title is required.')
      const scheduledLocal = str(args.scheduled_at) || undefined
      const scheduledAt = scheduledLocal ? localToUtcIso(scheduledLocal, tz) : null
      let dueDate = str(args.due_date) || null
      if (dueDate && !YMD.test(dueDate)) throw new Error('due_date must be YYYY-MM-DD.')
      if (!dueDate && scheduledLocal) dueDate = scheduledLocal.slice(0, 10)

      const { count } = await ctx.db.from('tasks').select('id', { count: 'exact', head: true }).is('deleted_at', null)

      const { data, error } = await ctx.db
        .from('tasks')
        .insert({
          user_id: ctx.info.userId,
          title,
          description: str(args.description) ?? null,
          project_id: str(args.project_id) || null,
          section_id: null,
          status: scheduledAt ? 'scheduled' : 'todo',
          link_url: null,
          scheduled_at: scheduledAt,
          duration_minutes: typeof args.duration_minutes === 'number' ? args.duration_minutes : 30,
          recurrence_rule: null,
          is_recurring_template: false,
          due_date: dueDate,
          position: count ?? 0,
        })
        .select(TASK_COLUMNS)
        .single()
      if (error) throw new Error(error.message)
      const row = data as unknown as TaskRow
      await logActivity(ctx, 'task', row.id, 'created', { title, source: 'assistant' })
      ctx.changed = true
      return { created: presentTask(row, tz) }
    }

    case 'update_task': {
      const id = str(args.task_id)
      if (!id) throw new Error('task_id is required.')
      const task = await getTask(ctx, id)
      const payload: Record<string, unknown> = {}

      if (str(args.title)?.trim()) payload.title = str(args.title)!.trim()
      if (typeof args.description === 'string') payload.description = args.description || null
      if (typeof args.duration_minutes === 'number') payload.duration_minutes = args.duration_minutes
      if (typeof args.project_id === 'string') payload.project_id = args.project_id || null
      if (typeof args.due_date === 'string') {
        if (args.due_date && !YMD.test(args.due_date)) throw new Error('due_date must be YYYY-MM-DD.')
        payload.due_date = args.due_date || null
      }
      if (typeof args.scheduled_at === 'string') {
        payload.scheduled_at = args.scheduled_at ? localToUtcIso(args.scheduled_at, tz) : null
        if (args.scheduled_at && args.due_date === undefined) payload.due_date = args.scheduled_at.slice(0, 10)
      }

      const status = str(args.status) as TaskStatus | undefined
      if (status && !TASK_STATUSES.includes(status)) throw new Error(`Unknown status "${status}".`)

      if (status === 'done' && task.status !== 'done') {
        if (Object.keys(payload).length) {
          const { error } = await ctx.db.from('tasks').update(payload).eq('id', id)
          if (error) throw new Error(error.message)
        }
        await completeTask(ctx, task)
      } else {
        if (status) {
          payload.status = status
          if (status !== 'done') payload.completed_at = null
        }
        if (!Object.keys(payload).length) return { unchanged: presentTask(task, tz) }
        const { error } = await ctx.db.from('tasks').update(payload).eq('id', id)
        if (error) throw new Error(error.message)
        await logActivity(ctx, 'task', id, 'updated', { ...payload, source: 'assistant' })
        ctx.changed = true
      }
      return { updated: presentTask(await getTask(ctx, id), tz) }
    }

    case 'complete_task': {
      const id = str(args.task_id)
      if (!id) throw new Error('task_id is required.')
      const task = await getTask(ctx, id)
      if (task.status === 'done') return { already_done: presentTask(task, tz) }
      await completeTask(ctx, task)
      return { completed: presentTask(await getTask(ctx, id), tz) }
    }

    case 'delete_task': {
      const id = str(args.task_id)
      if (!id) throw new Error('task_id is required.')
      const task = await getTask(ctx, id)
      if (args.confirmed !== true || !ctx.allowDelete(id)) {
        return {
          needs_confirmation: true,
          task_id: id,
          title: task.title,
          instruction: 'Nothing was deleted. Ask the user to confirm deleting this task, then wait for their reply.',
        }
      }
      const { error } = await ctx.db.from('tasks').update({ deleted_at: new Date().toISOString() }).eq('id', id)
      if (error) throw new Error(error.message)
      await logActivity(ctx, 'task', id, 'deleted', { source: 'assistant' })
      ctx.changed = true
      return { deleted: { id, title: task.title }, note: 'Moved to trash; it can be restored from History.' }
    }

    case 'get_daily_checklist': {
      const date = str(args.date) || checklistToday()
      if (!YMD.test(date)) throw new Error('date must be YYYY-MM-DD.')
      const items = await loadChecklist(ctx, date)
      const present = (i: (typeof items)[number]) => ({
        id: i.id,
        title: i.title,
        time_local: i.scheduled_at ? utcToLocal(i.scheduled_at, tz).slice(11) : undefined,
      })
      return {
        date,
        total: items.length,
        done_count: items.filter((i) => i.completed).length,
        left: items.filter((i) => !i.completed).map(present),
        done: items.filter((i) => i.completed).map(present),
      }
    }

    case 'set_checklist_item': {
      const id = str(args.item_id)
      if (!id) throw new Error('item_id is required.')
      const completed = args.completed !== false
      const { data, error } = await ctx.db
        .from('daily_checklist_items')
        .update({ completed, completed_at: completed ? new Date().toISOString() : null })
        .eq('id', id)
        .is('deleted_at', null)
        .select('id, title, completed, date')
        .maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Checklist item not found. Call get_daily_checklist to look up the right id.')
      await logActivity(ctx, 'checklist', id, completed ? 'completed' : 'uncompleted', { title: data.title })
      ctx.changed = true
      return { item: data }
    }

    case 'add_checklist_item': {
      const title = str(args.title)?.trim()
      if (!title) throw new Error('A title is required.')
      const date = str(args.date) || checklistToday()
      if (!YMD.test(date)) throw new Error('date must be YYYY-MM-DD.')
      const existing = await loadChecklist(ctx, date)
      const row: Record<string, unknown> = { user_id: ctx.info.userId, title, date, position: existing.length, mode: 'daily' }
      let res = await ctx.db.from('daily_checklist_items').insert(row).select('id, title, date').single()
      if (res.error && /mode/.test(res.error.message)) {
        delete row.mode
        res = await ctx.db.from('daily_checklist_items').insert(row).select('id, title, date').single()
      }
      if (res.error) throw new Error(res.error.message)
      await logActivity(ctx, 'checklist', res.data.id, 'created', { title })
      ctx.changed = true
      return { added: res.data }
    }

    default:
      throw new Error(`Unknown tool "${name}".`)
  }
}

/** Push CRM changes to Google (Tasks/Calendar) using the caller's own token. Best effort. */
export async function pushGoogleSync(authHeader: string, info: UserInfo): Promise<void> {
  if (!info.googleSyncEnabled) return
  try {
    await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/google-sync`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        apikey: Deno.env.get('SUPABASE_ANON_KEY')!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ direction: 'push', setup_watch: false, incremental: false }),
    })
  } catch (err) {
    console.error('[google push]', err)
  }
}
