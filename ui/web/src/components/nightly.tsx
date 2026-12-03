import { useMutation, useQueryClient } from "@tanstack/react-query"
import { CalendarClock, ExternalLink, Hand, LoaderCircle, MoonStar, Play, TriangleAlert } from "lucide-react"
import { Chip, ExpandCard } from "@/components/expand"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { api, queryKeys, type Nightly, type Project } from "@/lib/api"
import { ago } from "@/lib/format"

function RunBadge({ last }: { last: NonNullable<Nightly["last"]> }) {
  if (last.status !== "completed") return <Badge variant="outline" className="border-sky-500 text-sky-600">running</Badge>
  if (last.conclusion === "success") return <Badge variant="outline" className="border-emerald-500 text-emerald-600">passed</Badge>
  return <Badge variant="outline" className="border-red-500 text-red-600">{last.conclusion || "failed"}</Badge>
}

// The project's nightly workflow (full e2e, Android, audit…): its latest run, and "Run now", which asks the
// control service to start it at once. A failed nightly opens a regression issue, as on schedule.
export function NightlyCard({ p }: { p: Project }) {
  const qc = useQueryClient()
  const m = useMutation({
    mutationFn: () => api.action(p.slug, "run_nightly"),
    onSuccess: () => void qc.invalidateQueries({ queryKey: queryKeys.project(p.slug) }),
  })
  const n = p.nightly
  if (!n) return null
  const pending = m.isPending || p.pending.some((r) => r.action === "run_nightly")
  const running = n.last?.status && n.last.status !== "completed"
  const warn = n.trigger === "workflow_dispatch"
  return (
    <ExpandCard id={`nightly:${p.slug}`} icon={MoonStar} title="Nightly checks" tone={warn ? "warn" : "primary"}
      summary={n.last ? <>
        <RunBadge last={n.last} />
        <Chip icon={n.last.event === "schedule" ? CalendarClock : Hand}>{ago(n.last.createdAt)}</Chip>
        {warn && <Chip icon={TriangleAlert} tone="warn">can't start it</Chip>}
      </> : <Chip>no run yet</Chip>}
      actions={
        <Button size="sm" variant="outline" disabled={pending || !!running || n.trigger === "none"} onClick={() => m.mutate()}>
          {pending ? <LoaderCircle className="size-4 animate-spin" /> : <Play className="size-4" />}
          <span className="hidden sm:inline">{pending ? "Starting…" : running ? "Running" : "Run now"}</span>
        </Button>
      }
      bodyClassName="grid gap-2 text-sm">
      <p className="text-muted-foreground"><code>{n.workflow}</code> on main: the exhaustive suites that don't run on every PR. A failure opens a regression issue.</p>
      {n.last && (
        <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
          {n.last.event === "schedule" ? "Scheduled" : "Started by hand"} {ago(n.last.createdAt)}
          {n.last.status === "completed" && <> · finished {ago(n.last.updatedAt)}</>}
          <a href={n.last.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline"><ExternalLink className="size-3.5" />open run</a>
        </p>
      )}
      {warn && (
        <p className="text-xs text-amber-600">
          The agents' token can't start this workflow directly (Actions is read-only). Add{" "}
          <code>repository_dispatch: {"{ types: [adlc-nightly] }"}</code> under <code>on:</code> in {n.workflow}.
        </p>
      )}
      {n.trigger === "none" && <p className="text-xs text-muted-foreground">No manual trigger in {n.workflow} on main.</p>}
    </ExpandCard>
  )
}
