import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { HiOutlineSparkles, HiXMark, HiMicrophone, HiPaperAirplane, HiSpeakerWave, HiSpeakerXMark, HiOutlineTrash } from 'react-icons/hi2'
import { useAuth } from '@/contexts/AuthContext'
import { askAssistant, type AssistantHistory } from '@/lib/assistant'
import { triggerGoogleSync, triggerGoogleSyncAfterCompletion } from '@/lib/googleCalendar'
import { cn } from '@/lib/utils'

interface ChatMessage {
  role: 'user' | 'assistant' | 'error'
  text: string
}

// Minimal Web Speech API typing (not in lib.dom for webkit-prefixed builds).
interface SpeechRecognitionResultLike {
  isFinal: boolean
  0: { transcript: string }
}
interface SpeechRecognitionEventLike {
  resultIndex: number
  results: ArrayLike<SpeechRecognitionResultLike>
}
interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((e: SpeechRecognitionEventLike) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike

function getRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

const STORE_KEY = 'assistant_chat_v1'
const SPEAK_KEY = 'assistant_speak'

function loadStored(): { messages: ChatMessage[]; history: AssistantHistory } {
  try {
    const raw = sessionStorage.getItem(STORE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed.messages) && Array.isArray(parsed.history)) return parsed
    }
  } catch {
    // storage unavailable
  }
  return { messages: [], history: [] }
}

function loadSpeakPref(): boolean {
  try {
    return localStorage.getItem(SPEAK_KEY) !== '0'
  } catch {
    return true
  }
}

const SUGGESTIONS = [
  "What's due this week?",
  'Add a task to call the bank tomorrow at 10',
  "What's overdue?",
]

export function AssistantPanel() {
  const { user, googleSyncEnabled } = useAuth()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [{ messages, history }, setChat] = useState(loadStored)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [listening, setListening] = useState(false)
  const [speak, setSpeak] = useState(loadSpeakPref)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const speechSupported = typeof window !== 'undefined' && !!getRecognitionCtor()
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window

  useEffect(() => {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify({ messages, history }))
    } catch {
      // storage unavailable
    }
  }, [messages, history])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, busy, open])

  useEffect(() => {
    if (open && !speechSupported) inputRef.current?.focus()
  }, [open, speechSupported])

  useEffect(() => () => {
    recognitionRef.current?.abort()
    if (ttsSupported) window.speechSynthesis.cancel()
  }, [ttsSupported])

  const speakText = useCallback((text: string) => {
    if (!ttsSupported) return
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = navigator.language || 'en-US'
    window.speechSynthesis.speak(utterance)
  }, [ttsSupported])

  const send = useCallback(async (text: string, viaVoice = false) => {
    const message = text.trim()
    if (!message || busy) return
    setInput('')
    setBusy(true)
    setChat((c) => ({ ...c, messages: [...c.messages, { role: 'user', text: message }] }))
    try {
      const result = await askAssistant(message, history)
      setChat((c) => ({
        history: result.history,
        messages: [...c.messages, { role: 'assistant', text: result.reply }],
      }))
      if (result.changed) {
        queryClient.invalidateQueries({ queryKey: ['tasks'] })
        queryClient.invalidateQueries({ queryKey: ['checklist'] })
        queryClient.invalidateQueries({ queryKey: ['calendar-events'] })
        queryClient.invalidateQueries({ queryKey: ['activity'] })
        if (googleSyncEnabled) {
          if (result.completed) triggerGoogleSyncAfterCompletion()
          else triggerGoogleSync('push')
        }
      }
      if (viaVoice && speak) speakText(result.reply)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Something went wrong.'
      setChat((c) => ({ ...c, messages: [...c.messages, { role: 'error', text: msg }] }))
    } finally {
      setBusy(false)
    }
  }, [busy, history, queryClient, googleSyncEnabled, speak, speakText])

  const stopListening = useCallback(() => {
    recognitionRef.current?.stop()
  }, [])

  const startListening = useCallback(() => {
    const Ctor = getRecognitionCtor()
    if (!Ctor || busy) return
    if (ttsSupported) window.speechSynthesis.cancel()
    const rec = new Ctor()
    rec.lang = navigator.language || 'en-US'
    rec.interimResults = true
    rec.continuous = false
    let finalText = ''
    rec.onresult = (e) => {
      let interim = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i]
        if (r.isFinal) finalText += r[0].transcript
        else interim += r[0].transcript
      }
      setInput((finalText + interim).trim())
    }
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setChat((c) => ({ ...c, messages: [...c.messages, { role: 'error', text: 'Microphone access is blocked. Allow it in your browser settings, or type instead.' }] }))
      }
    }
    rec.onend = () => {
      setListening(false)
      recognitionRef.current = null
      if (finalText.trim()) void send(finalText, true)
    }
    recognitionRef.current = rec
    setListening(true)
    try {
      rec.start()
    } catch {
      setListening(false)
      recognitionRef.current = null
    }
  }, [busy, send, ttsSupported])

  const toggleSpeak = () => {
    setSpeak((s) => {
      const next = !s
      try {
        localStorage.setItem(SPEAK_KEY, next ? '1' : '0')
      } catch {
        // storage unavailable
      }
      if (!next && ttsSupported) window.speechSynthesis.cancel()
      return next
    })
  }

  const clearChat = () => {
    if (ttsSupported) window.speechSynthesis.cancel()
    setChat({ messages: [], history: [] })
  }

  if (!user) return null

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open assistant"
          className="fixed z-[140] flex h-14 w-14 items-center justify-center rounded-full bg-accent text-white shadow-[0_8px_30px_rgba(77,155,255,0.35)] transition-transform hover:bg-accent-hover active:scale-95"
          style={{
            right: 'max(1rem, env(safe-area-inset-right, 1rem))',
            bottom: 'max(1rem, env(safe-area-inset-bottom, 1rem))',
          }}
        >
          <HiOutlineSparkles className="h-6 w-6" />
        </button>
      )}

      {open && (
        <div
          role="dialog"
          aria-label="Assistant"
          className="fixed z-[160] flex flex-col glass-card p-0 overflow-hidden shadow-2xl inset-x-2 sm:inset-x-auto sm:w-[400px]"
          style={{
            right: 'max(0.5rem, env(safe-area-inset-right, 0.5rem))',
            bottom: 'max(0.5rem, env(safe-area-inset-bottom, 0.5rem))',
            height: 'min(640px, calc(100dvh - 5rem - env(safe-area-inset-top, 0px)))',
          }}
        >
          <div className="flex items-center gap-2 border-b border-white/10 px-4 py-3">
            <HiOutlineSparkles className="h-5 w-5 text-accent" />
            <h2 className="flex-1 text-base font-semibold font-display text-foreground">Assistant</h2>
            {ttsSupported && (
              <button
                type="button"
                onClick={toggleSpeak}
                aria-label={speak ? 'Turn off spoken replies' : 'Turn on spoken replies'}
                title={speak ? 'Spoken replies on (for voice questions)' : 'Spoken replies off'}
                className="rounded-lg p-2 text-muted hover:bg-white/8 hover:text-foreground"
              >
                {speak ? <HiSpeakerWave className="h-5 w-5" /> : <HiSpeakerXMark className="h-5 w-5" />}
              </button>
            )}
            {messages.length > 0 && (
              <button
                type="button"
                onClick={clearChat}
                aria-label="Clear conversation"
                title="Clear conversation"
                className="rounded-lg p-2 text-muted hover:bg-white/8 hover:text-foreground"
              >
                <HiOutlineTrash className="h-5 w-5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => { setOpen(false); recognitionRef.current?.abort() }}
              aria-label="Close assistant"
              className="rounded-lg p-2 text-muted hover:bg-white/8 hover:text-foreground"
            >
              <HiXMark className="h-5 w-5" />
            </button>
          </div>

          <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 space-y-3">
            {messages.length === 0 && (
              <div className="space-y-3 pt-2">
                <p className="text-sm text-muted">
                  {speechSupported ? 'Tap the mic and talk, or type.' : 'Type a request.'} I can manage your tasks and daily checklist.
                </p>
                <div className="flex flex-wrap gap-2">
                  {SUGGESTIONS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => void send(s)}
                      className="glass-inset rounded-full px-3 py-1.5 text-xs text-foreground hover:bg-white/8"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={cn('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
                <div
                  className={cn(
                    'max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-sm leading-relaxed',
                    m.role === 'user' && 'bg-accent text-white rounded-br-md',
                    m.role === 'assistant' && 'glass-inset text-foreground rounded-bl-md',
                    m.role === 'error' && 'bg-danger/10 text-danger rounded-bl-md'
                  )}
                >
                  {m.text}
                </div>
              </div>
            ))}
            {busy && (
              <div className="flex justify-start">
                <div className="glass-inset rounded-2xl rounded-bl-md px-3.5 py-2 text-sm text-muted">
                  <span className="inline-flex gap-1">
                    <span className="animate-pulse">●</span>
                    <span className="animate-pulse [animation-delay:150ms]">●</span>
                    <span className="animate-pulse [animation-delay:300ms]">●</span>
                  </span>
                </div>
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => { e.preventDefault(); void send(input) }}
            className="flex items-end gap-2 border-t border-white/10 p-3"
          >
            {speechSupported && (
              <button
                type="button"
                onClick={listening ? stopListening : startListening}
                disabled={busy}
                aria-label={listening ? 'Stop listening' : 'Speak'}
                className={cn(
                  'flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-50',
                  listening ? 'bg-danger text-white animate-pulse' : 'glass-inset text-foreground hover:bg-white/8'
                )}
              >
                <HiMicrophone className="h-5 w-5" />
              </button>
            )}
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send(input)
                }
              }}
              placeholder={listening ? 'Listening…' : 'Ask about your tasks…'}
              className="glass-inset min-h-10 max-h-32 flex-1 resize-none rounded-xl px-3 py-2 text-base sm:text-sm text-foreground placeholder:text-muted outline-none focus-visible:ring-2 focus-visible:ring-white/20"
            />
            <button
              type="submit"
              disabled={busy || !input.trim()}
              aria-label="Send"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent text-white hover:bg-accent-hover disabled:opacity-50"
            >
              <HiPaperAirplane className="h-5 w-5" />
            </button>
          </form>
        </div>
      )}
    </>
  )
}
