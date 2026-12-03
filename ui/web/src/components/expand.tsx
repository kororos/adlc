import { ChevronRight, Info as InfoIcon } from "lucide-react"
import { useState, type ReactNode } from "react"
import { useOpen } from "@/lib/use-open"
import { Card } from "@/components/ui/card"
import { cn } from "@/lib/utils"

type Tone = "default" | "primary" | "ok" | "warn" | "danger"
const ICON_TONE: Record<Tone, string> = {
  default: "bg-muted text-muted-foreground",
  primary: "bg-primary/12 text-primary",
  ok: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  warn: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  danger: "bg-red-500/12 text-red-600 dark:text-red-400",
}

// A card whose body folds away: an icon, a title, a one-line summary (text or chips) and actions that stay
// visible when it's closed.
export function ExpandCard({ id, icon: Icon, title, summary, actions, tone = "primary", defaultOpen = false, open: openProp, onOpenChange, className, bodyClassName, children }: {
  id?: string; icon: typeof InfoIcon; title: ReactNode; summary?: ReactNode; actions?: ReactNode; tone?: Tone
  defaultOpen?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void; className?: string; bodyClassName?: string; children: ReactNode
}) {
  const [ownOpen, setOwnOpen] = useOpen(openProp === undefined ? id : undefined, defaultOpen)
  const open = openProp ?? ownOpen
  const setOpen = onOpenChange ?? setOwnOpen
  return (
    <Card className={cn("gap-0 py-0", className)}>
      <div className="flex min-w-0 items-center gap-3 px-4 py-3">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg", ICON_TONE[tone])}><Icon className="size-4" /></span>
          <span className="grid min-w-0 flex-1 gap-0.5">
            <span className="font-semibold">{title}</span>
            {summary && <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">{summary}</span>}
          </span>
          <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        </button>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {open && <div className={cn("min-w-0 border-t px-4 py-4", bodyClassName)}>{children}</div>}
    </Card>
  )
}

// A section heading that folds its content (Needs you, Queue milestones…). Empty sections start closed.
export function ExpandSection({ id, icon: Icon, title, count, summary, defaultOpen, children }: {
  id?: string; icon: typeof InfoIcon; title: ReactNode; count?: number; summary?: ReactNode; defaultOpen?: boolean; children: ReactNode
}) {
  const [open, setOpen] = useOpen(id, defaultOpen ?? (count === undefined || count > 0))
  return (
    <section className="grid gap-3">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 items-center gap-2 text-left">
        <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        <Icon className="size-4 shrink-0 text-primary" />
        <span className="font-semibold">{title}</span>
        {count !== undefined && <span className={cn("rounded-full px-2 text-xs font-medium tabular-nums", count ? "bg-primary/12 text-primary" : "bg-muted text-muted-foreground")}>{count}</span>}
        {summary && <span className="min-w-0 truncate text-xs text-muted-foreground">{summary}</span>}
      </button>
      {open && <div className="grid min-w-0 gap-3">{children}</div>}
    </section>
  )
}

// An explanation behind an "i": the text shows only when asked for.
export function Info({ children, label = "What is this?" }: { children: ReactNode; label?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" aria-expanded={open} aria-label={label} title={label} onClick={(e) => { e.stopPropagation(); setOpen(!open) }}
        className={cn("inline-grid size-5 shrink-0 place-items-center rounded-full align-middle text-muted-foreground hover:bg-muted hover:text-foreground", open && "bg-muted text-foreground")}>
        <InfoIcon className="size-3.5" />
      </button>
      {open && <span className="col-span-full block basis-full rounded-lg bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">{children}</span>}
    </>
  )
}

// A small icon + text pill for summaries.
export function Chip({ icon: Icon, tone = "default", title, children, className }: {
  icon?: typeof InfoIcon; tone?: Tone; title?: string; children: ReactNode; className?: string
}) {
  const tones: Record<Tone, string> = {
    default: "bg-muted text-muted-foreground",
    primary: "bg-primary/12 text-primary",
    ok: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
    warn: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
    danger: "bg-red-500/12 text-red-700 dark:text-red-400",
  }
  return (
    <span title={title} className={cn("inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium whitespace-nowrap", tones[tone], className)}>
      {Icon && <Icon className="size-3 shrink-0" />}<span className="truncate">{children}</span>
    </span>
  )
}
