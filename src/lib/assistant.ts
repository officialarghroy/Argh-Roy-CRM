import { FunctionsHttpError } from '@supabase/supabase-js'
import { supabase } from '@/lib/supabase'

/** Gemini conversation turns, kept opaque so thought signatures round-trip untouched. */
export type AssistantHistory = unknown[]

export interface AssistantResult {
  reply: string
  history: AssistantHistory
  changed: boolean
  completed: boolean
}

export async function askAssistant(message: string, history: AssistantHistory): Promise<AssistantResult> {
  const { data, error } = await supabase.functions.invoke('assistant', {
    body: {
      message,
      history,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  })

  if (error) {
    let message = 'The assistant could not be reached.'
    if (error instanceof FunctionsHttpError) {
      try {
        const body = (await error.context.json()) as { error?: string }
        if (body?.error) message = body.error
      } catch {
        // non-JSON body
      }
    } else if (error instanceof Error && error.message) {
      message = error.message
    }
    throw new Error(message)
  }
  if (data?.error) throw new Error(data.error)
  return data as AssistantResult
}
