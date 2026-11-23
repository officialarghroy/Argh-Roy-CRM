import { useMemo, useState } from 'react'
import { Navigate } from 'react-router-dom'
import {
  HiOutlineLockClosed,
  HiOutlinePlus,
  HiOutlineTrash,
  HiOutlinePencil,
  HiOutlineDocumentText,
  HiOutlineBriefcase,
} from 'react-icons/hi'
import { Header } from '@/components/layout/Header'
import { usePageLayout } from '@/hooks/usePageLayout'
import { useAuth } from '@/contexts/AuthContext'
import { useToast } from '@/contexts/ToastContext'
import { useBizData, unlockBizData, type BizEntryInput } from '@/hooks/useBizData'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Card } from '@/components/ui/Card'
import { Badge } from '@/components/ui/Badge'
import { SearchField } from '@/components/ui/SearchField'
import { cn } from '@/lib/utils'
import type { BizEntry, BizEntryKind, BizProjectStatus } from '@/types/database'

const STATUS_LABELS: Record<BizProjectStatus, string> = {
  active: 'Active',
  on_hold: 'On hold',
  done: 'Done',
}

const STATUS_VARIANTS: Record<BizProjectStatus, 'info' | 'warning' | 'success'> = {
  active: 'info',
  on_hold: 'warning',
  done: 'success',
}

const UNLOCK_MESSAGES: Record<string, string> = {
  wrong: 'Wrong password.',
  locked: 'Too many wrong tries. Biz Data is locked for 10 minutes.',
  not_set: 'No Biz Data password is set for this account yet.',
  forbidden: 'Only admins can open Biz Data.',
}

export function BizData() {
  const { isAdmin, loading } = useAuth()
  const [password, setPassword] = useState<string | null>(null)

  if (loading) {
    return <div className="flex flex-1 items-center justify-center text-muted">Loading...</div>
  }
  if (!isAdmin) return <Navigate to="/projects" replace />

  return password ? (
    <UnlockedBizData password={password} onLock={() => setPassword(null)} />
  ) : (
    <BizLockScreen onUnlock={setPassword} />
  )
}

function BizLockScreen({ onUnlock }: { onUnlock: (password: string) => void }) {
  const { openSidebar } = usePageLayout()
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!value) return
    setBusy(true)
    setError(null)
    try {
      const result = await unlockBizData(value)
      if (result === 'ok') {
        onUnlock(value)
      } else {
        setError(UNLOCK_MESSAGES[result] ?? 'Could not unlock.')
        setValue('')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not unlock.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col flex-1">
      <Header title="Biz Data" subtitle="Private notes and projects" onMenuClick={openSidebar} />
      <div className="flex flex-1 items-start justify-center p-4 pt-16 lg:pt-24">
        <Card className="w-full max-w-sm">
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="flex flex-col items-center text-center gap-2 mb-2">
              <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/[0.06] ring-1 ring-white/10">
                <HiOutlineLockClosed className="h-6 w-6 text-foreground" />
              </span>
              <h2 className="text-lg font-semibold text-foreground">Biz Data is locked</h2>
              <p className="text-sm text-muted">Enter the Biz Data password to continue.</p>
            </div>
            <Input
              type="password"
              inputMode="numeric"
              autoComplete="off"
              placeholder="Password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoFocus
              aria-label="Biz Data password"
            />
            {error && (
              <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400">
                {error}
              </p>
            )}
            <Button type="submit" className="w-full min-h-[44px]" disabled={!value || busy}>
              {busy ? 'Checking...' : 'Unlock'}
            </Button>
          </form>
        </Card>
      </div>
    </div>
  )
}

interface Draft extends BizEntryInput {
  isNew: boolean
}

function UnlockedBizData({ password, onLock }: { password: string; onLock: () => void }) {
  const { openSidebar } = usePageLayout()
  const toast = useToast()
  const { data: entries = [], isLoading, refetch, saveEntry, deleteEntry, clear } = useBizData(password)
  const [tab, setTab] = useState<BizEntryKind>('note')
  const [search, setSearch] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)

  const lock = () => {
    clear()
    onLock()
  }

  const counts = useMemo(
    () => ({
      note: entries.filter((e) => e.kind === 'note').length,
      project: entries.filter((e) => e.kind === 'project').length,
    }),
    [entries]
  )

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    return entries.filter(
      (e) =>
        e.kind === tab &&
        (!q || e.title.toLowerCase().includes(q) || e.content.toLowerCase().includes(q))
    )
  }, [entries, tab, search])

  const startNew = () =>
    setDraft({
      isNew: true,
      kind: tab,
      title: '',
      content: '',
      status: tab === 'project' ? 'active' : null,
    })

  const startEdit = (entry: BizEntry) =>
    setDraft({
      isNew: false,
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      content: entry.content,
      status: entry.status,
    })

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!draft || !draft.title.trim()) return
    try {
      await saveEntry.mutateAsync(draft)
      toast.success(draft.kind === 'note' ? 'Note saved' : 'Project saved')
      setDraft(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save')
    }
  }

  const handleDelete = async (entry: BizEntry) => {
    if (!window.confirm(`Delete "${entry.title}"? This can't be undone.`)) return
    try {
      await deleteEntry.mutateAsync(entry.id)
      if (draft?.id === entry.id) setDraft(null)
      toast.success('Deleted')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete')
    }
  }

  const label = tab === 'note' ? 'Note' : 'Project'

  return (
    <div className="flex flex-col flex-1">
      <Header
        title="Biz Data"
        subtitle="Private notes and projects"
        onMenuClick={openSidebar}
        onRefresh={() => refetch()}
        actions={
          <div className="flex gap-2">
            <Button size="sm" onClick={startNew} aria-label={`New ${label}`}>
              <HiOutlinePlus className="h-4 w-4" />
              <span className="hidden sm:inline">New {label}</span>
            </Button>
            <Button size="sm" variant="secondary" onClick={lock} aria-label="Lock Biz Data">
              <HiOutlineLockClosed className="h-4 w-4" />
              <span className="hidden sm:inline">Lock</span>
            </Button>
          </div>
        }
      />

      <div className="flex-1 p-4 lg:p-6 space-y-4 max-w-3xl w-full">
        <div className="flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between">
          <div className="inline-flex rounded-xl bg-white/[0.04] p-1 ring-1 ring-white/10">
            {(['note', 'project'] as const).map((kind) => (
              <button
                key={kind}
                onClick={() => {
                  setTab(kind)
                  setDraft(null)
                }}
                className={cn(
                  'flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors',
                  tab === kind ? 'bg-white/10 text-foreground' : 'text-muted hover:text-foreground'
                )}
              >
                {kind === 'note' ? (
                  <HiOutlineDocumentText className="h-4 w-4" />
                ) : (
                  <HiOutlineBriefcase className="h-4 w-4" />
                )}
                {kind === 'note' ? 'Notes' : 'Projects'}
                <span className="text-xs text-muted">{counts[kind]}</span>
              </button>
            ))}
          </div>
          <div className="sm:w-64">
            <SearchField value={search} onChange={setSearch} placeholder={`Search ${label.toLowerCase()}s...`} />
          </div>
        </div>

        {draft?.isNew && <EntryEditor draft={draft} setDraft={setDraft} onSubmit={handleSave} saving={saveEntry.isPending} />}

        {isLoading ? (
          <div className="text-center text-muted py-12">Loading...</div>
        ) : visible.length === 0 && !draft?.isNew ? (
          <Card className="text-center py-12">
            <p className="text-muted mb-4">
              {search ? `No ${label.toLowerCase()}s match your search.` : `No ${label.toLowerCase()}s yet.`}
            </p>
            {!search && (
              <Button onClick={startNew}>
                <HiOutlinePlus className="h-4 w-4" />
                Create first {label.toLowerCase()}
              </Button>
            )}
          </Card>
        ) : (
          visible.map((entry) =>
            draft && !draft.isNew && draft.id === entry.id ? (
              <EntryEditor
                key={entry.id}
                draft={draft}
                setDraft={setDraft}
                onSubmit={handleSave}
                saving={saveEntry.isPending}
              />
            ) : (
              <Card key={entry.id}>
                <div className="flex items-start justify-between gap-3 mb-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-base font-semibold text-foreground break-words">{entry.title}</h3>
                      {entry.kind === 'project' && entry.status && (
                        <Badge variant={STATUS_VARIANTS[entry.status]}>{STATUS_LABELS[entry.status]}</Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted mt-0.5">
                      Updated {new Date(entry.updated_at).toLocaleString()}
                    </p>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button
                      onClick={() => startEdit(entry)}
                      className="p-1.5 text-muted hover:text-foreground rounded"
                      aria-label="Edit"
                    >
                      <HiOutlinePencil className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => handleDelete(entry)}
                      className="p-1.5 text-muted hover:text-danger rounded"
                      aria-label="Delete"
                    >
                      <HiOutlineTrash className="h-4 w-4" />
                    </button>
                  </div>
                </div>
                <p className="text-sm text-muted whitespace-pre-wrap break-words">
                  {entry.content || 'No details yet. Click edit to add.'}
                </p>
              </Card>
            )
          )
        )}
      </div>
    </div>
  )
}

function EntryEditor({
  draft,
  setDraft,
  onSubmit,
  saving,
}: {
  draft: Draft
  setDraft: (draft: Draft | null) => void
  onSubmit: (e: React.FormEvent) => void
  saving: boolean
}) {
  const isProject = draft.kind === 'project'
  return (
    <Card>
      <form onSubmit={onSubmit} className="space-y-3">
        <Input
          placeholder={isProject ? 'Project name...' : 'Note title...'}
          value={draft.title}
          onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          autoFocus
        />
        {isProject && (
          <div className="flex gap-2 flex-wrap">
            {(Object.keys(STATUS_LABELS) as BizProjectStatus[]).map((status) => (
              <button
                key={status}
                type="button"
                onClick={() => setDraft({ ...draft, status })}
                className={cn(
                  'rounded-full px-3 py-1 text-xs font-medium ring-1 transition-colors',
                  draft.status === status
                    ? 'bg-white/10 text-foreground ring-white/20'
                    : 'text-muted ring-white/10 hover:text-foreground'
                )}
              >
                {STATUS_LABELS[status]}
              </button>
            ))}
          </div>
        )}
        <textarea
          value={draft.content}
          onChange={(e) => setDraft({ ...draft, content: e.target.value })}
          rows={8}
          className="w-full glass-inset px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/40"
          placeholder={isProject ? 'Project details, numbers, contacts...' : 'Write your note...'}
        />
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={!draft.title.trim() || saving}>
            {saving ? 'Saving...' : 'Save'}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  )
}
