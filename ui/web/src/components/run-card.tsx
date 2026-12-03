import { Link } from "@tanstack/react-router"
import {
  Activity, Bot, Check, Clock, ExternalLink, Eye, FileText, FlaskConical, GitPullRequest, Hammer, ListChecks, LoaderCircle,
  MonitorSmartphone, PencilRuler, RotateCcw, ScrollText, Search, ShieldAlert, ShieldCheck, TriangleAlert,
} from "lucide-react"
import { useState } from "react"
import { Chip, ExpandCard } from "@/components/expand"
import { RunLog } from "@/components/logs"
import { RunNow } from "@/components/run-now"
import { Card } from "@/components/ui/card"
import type { ActiveRun, ModelStep, Project } from "@/lib/api"
import { ago } from "@/lib/format"
import { SOURCE_LABEL, modelText, stepAgents } from "@/lib/models"
import { PHASES, currentPhaseIndex } from "@/lib/phases"
import { cn } from "@/lib/utils"

const PHASE_ICON: Record<(typeof PHASES)[number]["id"], typeof Search> = {
  understand: Search, design: PencilRuler, tests: FlaskConical, build: Hammer, verify: ShieldCheck, qa: MonitorSmartphone, review: Eye, release: GitPullRequest,
}
const PHASE_WHAT: Record<(typeof PHASES)[number]["id"], string> = {
  understand: "Maps the code the issue touches and writes the spec (or asks questions).",
  design: "The design, the tasks and the risk.",
  tests: "Acceptance tests first, from the spec and the design.",
  build: "Implements the tasks in parallel; the debugger fixes failures and findings.",
  verify: "Lint, typecheck, arch checks, build and the tests.",
  qa: "End-to-end flows on web and Android.",
  review: "Code review, and a security review when the change calls for it.",
  release: "Catches up with main and opens the PR.",
}
const SOURCE_TONE = { issue: "primary", dashboard: "primary", "adlc.yaml": "default", adlc: "default" } as const

// The Now tab's delivery run: a workflow of its phases (each with its model), the selected phase's agents
// and, for the phase in progress, what it's doing right now. The live transcript folds out below.
export function RunCard({ p, a }: { p: Project; a: ActiveRun }) {
  const current = currentPhaseIndex(a.progress)
  const [picked, setPicked] = useState<number | null>(null)
  const sel = Math.min(picked ?? current, PHASES.length - 1)
  const lead = a.models?.steps.find((s) => s.key === "lead")
  const leadModel = lead ? modelText("lead", lead.model, a.models?.leadDefault ?? p.leadModel) : (a.progress?.models?.lead ?? p.leadModel ?? "sonnet")
  const ignored = a.models?.ignored ?? []
  const scope = a.progress?.scope
  const risk = a.progress?.risk
  return (
    <div className="grid gap-3">
      <Card id="run-card" className="scroll-mt-4 gap-4 py-4">
        <div className="grid gap-2 px-4">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
            <a href={`https://github.com/${p.repo}/issues/${a.issue}`} target="_blank" rel="noreferrer" className="min-w-0 text-lg font-semibold hover:text-primary">
              <span className="font-mono text-muted-foreground">#{a.issue}</span> {a.title}
            </a>
            {a.run && (
              <Link to="/p/$slug/runs/$file" params={{ slug: p.slug, file: a.run.file }} className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-primary">
                <FileText className="size-3.5" />full log
              </Link>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {a.progress?.rework ? <Chip icon={RotateCcw} tone="warn" title="Changes to an open PR (requests, failed checks or conflicts); starts at Build">rework {a.progress.rework}</Chip> : null}
            {a.run && <Chip icon={Clock} title="started">{ago(a.run.started)}</Chip>}
            {a.run && <Chip icon={Activity} title="last output">{ago(a.run.updated)}</Chip>}
            <Chip icon={Bot} title="The lead: the delivery session that runs the agents">lead {leadModel}</Chip>
            {a.progress?.tasks ? <Chip icon={ListChecks}>{a.progress.tasks} tasks</Chip> : null}
            {scope && (
              <Chip icon={FlaskConical} title={scope === "full" ? "The agent's verifies run the full test suite" : scope === "auto" ? "Full suite if the design rates it high risk, else the affected tests" : "The agent's verifies run the affected tests; CI runs the full suite"}>
                {scope === "full" ? "full tests" : scope === "auto" ? "tests: auto" : "affected tests"}
              </Chip>
            )}
            {risk && <Chip icon={ShieldAlert} tone={risk === "high" ? "danger" : risk === "medium" ? "warn" : "ok"}>{risk} risk</Chip>}
            {ignored.length > 0 && <Chip icon={TriangleAlert} tone="warn" title={`Ignored in the issue's ADLC models: ${ignored.join(", ")}`}>{ignored.length} model line{ignored.length > 1 ? "s" : ""} ignored</Chip>}
          </div>
        </div>

        <ol className="grid grid-cols-4 gap-2 px-4 sm:grid-cols-8" aria-label="Delivery phases">
          {PHASES.map((ph, i) => {
            const state = i < current ? "done" : i === current ? "active" : "todo"
            const Icon = PHASE_ICON[ph.id]
            const agents = stepAgents(ph.id as ModelStep, a.models, a.progress?.models)
            const models = [...new Set(agents.map((x) => x.model))]
            const chosen = agents.some((x) => x.source !== "adlc")
            return (
              <li key={ph.id}>
                <button type="button" onClick={() => setPicked(i === current && picked !== null ? null : i)} aria-pressed={i === sel}
                  aria-current={state === "active" ? "step" : undefined}
                  className={cn("grid w-full justify-items-center gap-1 rounded-xl border px-1 py-2 text-center transition-colors hover:border-primary/50",
                    state === "active" && "border-primary bg-primary/8", state === "done" && "bg-primary/4", i === sel && "ring-2 ring-primary/30")}>
                  <span className={cn("relative grid size-8 place-items-center rounded-full",
                    state === "done" ? "bg-primary/15 text-primary" : state === "active" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground")}>
                    <Icon className="size-4" />
                    {state === "done" && <Check className="absolute -right-1 -bottom-1 size-3.5 rounded-full bg-primary p-0.5 text-primary-foreground" />}
                    {state === "active" && <span className="absolute -right-0.5 -top-0.5 size-2.5 animate-pulse rounded-full border-2 border-card bg-emerald-500" />}
                  </span>
                  <span className={cn("text-xs font-medium", state === "todo" && "text-muted-foreground")}>{ph.label}</span>
                  <span className={cn("max-w-full truncate font-mono text-[10px]", chosen ? "text-primary" : "text-muted-foreground")}
                    title={agents.map((x) => `${x.name}: ${x.model}`).join(", ")}>{models.join("·")}</span>
                </button>
              </li>
            )
          })}
        </ol>

        <PhaseDetail a={a} index={sel} current={current} />
      </Card>

      <ExpandCard id={`transcript:${p.slug}`} icon={ScrollText} title="Live transcript"
        summary={a.run ? <>what the lead says and does{" · "}last output {ago(a.run.updated)}</> : "waiting for the first output"}
        actions={a.run ? (
          <Link to="/p/$slug/runs/$file" params={{ slug: p.slug, file: a.run.file }} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-primary" title="Open the full log on its own page">
            <ExternalLink className="size-3.5" />
          </Link>
        ) : null}>
        {a.run ? <RunLog slug={p.slug} file={a.run.file} /> : <p className="text-sm text-muted-foreground">Waiting for the first output…</p>}
      </ExpandCard>
    </div>
  )
}

function PhaseDetail({ a, index, current }: { a: ActiveRun; index: number; current: number }) {
  const ph = PHASES[index]
  const Icon = PHASE_ICON[ph.id]
  const agents = stepAgents(ph.id as ModelStep, a.models, a.progress?.models)
  const status = index < current ? "done" : index === current ? "in progress" : "next"
  return (
    <div className="mx-4 grid gap-3 rounded-xl border bg-muted/30 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Icon className="size-4 text-primary" />
        <span className="font-medium">{ph.label}</span>
        <Chip tone={status === "done" ? "ok" : status === "in progress" ? "primary" : "default"}
          icon={status === "done" ? Check : status === "in progress" ? LoaderCircle : Clock}>{status}</Chip>
        <span className="text-xs text-muted-foreground">{PHASE_WHAT[ph.id]}</span>
      </div>
      <ul className="grid gap-1.5 sm:grid-cols-2">
        {agents.map((x) => (
          <li key={x.name} className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-lg border bg-card px-2.5 py-1.5 text-sm">
            <Bot className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="font-medium">{x.name}</span>
            <span className="ml-auto inline-flex items-center gap-1.5">
              <Chip tone={x.source === "adlc" ? "default" : "primary"} className="font-mono">{x.model}</Chip>
              <Chip tone={SOURCE_TONE[x.source]}>{SOURCE_LABEL[x.source]}</Chip>
            </span>
            {x.escalation && <span className="w-full pl-5 text-[11px] text-muted-foreground">{x.escalation}</span>}
          </li>
        ))}
      </ul>
      {index === current && <RunNow a={a} />}
      {index === current && !a.step && !(a.jobs ?? []).length && (
        <p className="text-xs text-muted-foreground">{a.run ? `Last output ${ago(a.run.updated)}.` : "Starting…"}</p>
      )}
    </div>
  )
}
