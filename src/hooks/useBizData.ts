import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase'
import { useAuth } from '@/contexts/AuthContext'
import type { BizEntry, BizEntryKind, BizProjectStatus } from '@/types/database'

export type BizUnlockResult = 'ok' | 'wrong' | 'locked' | 'not_set' | 'forbidden'

export async function unlockBizData(password: string): Promise<BizUnlockResult> {
  const { data, error } = await supabase.rpc('biz_unlock', { p_password: password })
  if (error) throw error
  return data as BizUnlockResult
}

export interface BizEntryInput {
  id?: string
  kind: BizEntryKind
  title: string
  content: string
  status?: BizProjectStatus | null
}

/**
 * Biz Data entries. The password is held only in memory by the page and is
 * re-verified server-side on every call.
 */
export function useBizData(password: string | null) {
  const { user } = useAuth()
  const queryClient = useQueryClient()
  const queryKey = ['biz-entries', user?.id]

  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('biz_list', { p_password: password })
      if (error) throw error
      return (data ?? []) as BizEntry[]
    },
    enabled: !!user && !!password,
    staleTime: 0,
    gcTime: 0,
  })

  const invalidate = () => queryClient.invalidateQueries({ queryKey })

  const saveEntry = useMutation({
    mutationFn: async (input: BizEntryInput) => {
      const { data, error } = await supabase.rpc('biz_save', {
        p_password: password,
        p_id: input.id ?? null,
        p_kind: input.kind,
        p_title: input.title,
        p_content: input.content,
        p_status: input.status ?? null,
      })
      if (error) throw error
      if (!data || !(data as BizEntry).id) throw new Error('Could not save. Unlock Biz Data again.')
      return data as BizEntry
    },
    onSuccess: invalidate,
  })

  const deleteEntry = useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await supabase.rpc('biz_delete', { p_password: password, p_id: id })
      if (error) throw error
      if (data !== true) throw new Error('Could not delete. Unlock Biz Data again.')
    },
    onSuccess: invalidate,
  })

  const clear = () => queryClient.removeQueries({ queryKey })

  return { ...query, saveEntry, deleteEntry, clear }
}
