import { useSyncExternalStore } from "react"
import { CircleCheck, CircleX, Clock, X } from "lucide-react"
import { cn } from "@/lib/utils"

// What happened to an action (pause, a switch, run next…): the control service applies it at once and
// answers with its log lines, shown here for a few seconds; failures stay until dismissed.
export type Notice = { id: number; kind: "ok" | "error" | "queued"; text: string }
let notices: Notice[] = []
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export function notify(kind: Notice["kind"], text: string) {
  const n = { id: nextId++, kind, text }
  notices = [...notices.slice(-3), n]
  emit()
  if (kind !== "error") setTimeout(() => dismiss(n.id), 6000)
}
export function dismiss(id: number) { notices = notices.filter((n) => n.id !== id); emit() }

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const snapshot = () => notices

const ICON = { ok: CircleCheck, error: CircleX, queued: Clock }

export function ActionToasts() {
  const list = useSyncExternalStore(subscribe, snapshot)
  if (!list.length) return null
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex flex-col items-end gap-2 sm:left-auto sm:w-96" role="status" aria-live="polite">
      {list.map((n) => {
        const Icon = ICON[n.kind]
        return (
          <div key={n.id} className={cn("pointer-events-auto flex w-full items-start gap-2 rounded-lg border bg-popover p-3 text-sm shadow-lg",
            n.kind === "error" && "border-destructive/50")}>
            <Icon className={cn("mt-0.5 size-4 shrink-0", n.kind === "ok" ? "text-emerald-600 dark:text-emerald-400" : n.kind === "error" ? "text-destructive" : "text-muted-foreground")} />
            <p className="min-w-0 flex-1 break-words whitespace-pre-line">{n.text}</p>
            <button type="button" className="text-muted-foreground hover:text-foreground" aria-label="Dismiss" onClick={() => dismiss(n.id)}><X className="size-4" /></button>
          </div>
        )
      })}
    </div>
  )
}
