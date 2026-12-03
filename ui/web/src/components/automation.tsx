import { useMutation, useQueryClient } from "@tanstack/react-query"
import { FlaskConical, GitMerge, GitPullRequest, Layers, ListStart, LoaderCircle, RefreshCw, RotateCcw, SlidersHorizontal, Timer, TrainFront, Workflow, Zap } from "lucide-react"
import { Chip, ExpandCard, Info } from "@/components/expand"
import { api, queryKeys, type AutomationKey, type Project, type Setting } from "@/lib/api"
import { cn } from "@/lib/utils"

const ABOUT: Record<AutomationKey, { icon: typeof Timer; title: string; what: string; values: Record<string, string> }> = {
  merge_train: {
    icon: TrainFront,
    title: "Merge train",
    what: "Approved agent PRs are merged one after another: each is brought up to date, checked and merged. You re-approve only when the PR’s own change differs from what you approved (carrying it onto a newer main, even through conflicts, keeps your approval).",
    values: { on: "merges", "dry-run": "reports only", off: "off" },
  },
  ci_auto_rework: {
    icon: RotateCcw,
    title: "Rework on failed checks and conflicts",
    what: "An agent PR whose checks fail or that conflicts with main goes back to the agent (twice at most, then to you).",
    values: { on: "on", off: "off" },
  },
  keep_prs_current: {
    icon: GitMerge,
    title: "Keep green PRs up to date",
    what: "An agent PR with green checks that fell behind main gets main merged in, so it stays mergeable.",
    values: { on: "on", off: "off" },
  },
  rework_first: {
    icon: ListStart,
    title: "Rework before new work",
    what: "Issues whose PR needs work (conflicts, failed checks, your review) run before new issues, so open PRs get finished first.",
    values: { on: "on", off: "off" },
  },
  max_open_prs: {
    icon: GitPullRequest,
    title: "Limit open PRs",
    what: "No new issue starts while this many agent PRs are open (waiting for your review, a merge or a rework). Reworks still run.",
    values: { off: "no limit" },
  },
  max_parallel_runs: {
    icon: Layers,
    title: "Parallel runs",
    what: "How many issues the agents work on at once. More finishes sooner, but the runs share your Claude plan's quota and the server, the Android emulator still takes one run at a time, and parallel PRs conflict more often.",
    values: { "1": "1 (one at a time)" },
  },
  update_before_merge: {
    icon: RefreshCw,
    title: "Update before merge",
    what: "A PR behind main is updated and re-checked before it merges (always), or only when main changed files it changes too, or lockfiles, migrations or CI config (overlap). Overlap needs \"Require branches to be up to date\" off in branch protection.",
    values: { always: "always", overlap: "only on overlap" },
  },
  verify_scope: {
    icon: FlaskConical,
    title: "Tests during delivery",
    what: "What the run's one full verify runs (later verifies re-run only the failed tests and the tests of what changed): the tests the change affects, plus lint, typecheck, arch checks and build on everything (affected), the whole suite (full), or full for high-risk issues and affected for the rest (auto; the run decides once its design sets the risk). PR CI always runs the full suite before a merge. The label adlc:verify-full or adlc:verify-affected on an issue overrides this for that issue.",
    values: { affected: "affected", auto: "auto (full if high risk)", full: "full" },
  },
  ci_one_pr: {
    icon: Workflow,
    title: "One PR's checks at a time",
    what: "ADLC's CI runners run every check of one PR to the end before the next PR's jobs start, so PRs become ready to merge one by one instead of all late together. Off: jobs of all PRs share the runners. Needs \"adlc-group-{0}\" in the ADLC_TEST_RUNS_ON and ADLC_ANDROID_RUNS_ON variables (without it, every job goes to any runner either way); a CI-only host follows it once it reports to this dashboard.",
    values: { on: "on", off: "off (all PRs share the runners)" },
  },
  run_time_limit: {
    icon: Timer,
    title: "Run time limit",
    what: "A delivery run that takes longer is stopped and its issue blocked; it pushed every finished phase, so relabelling adlc:ready resumes from there. Applies to runs that start after the change. Unlimited: a stuck run holds its slot until you stop it.",
    values: { "4h": "4 hours", "6h": "6 hours", off: "unlimited" },
  },
}
const SOURCE: Record<Setting["source"], string> = {
  dashboard: "set live (here or adlc set)", env: "set on the dev server", "adlc.yaml": "from adlc.yaml", default: "default",
}

// The automation switches, folded to a summary. Each applies at once through the control service; "reset"
// drops the dashboard's override and goes back to adlc.yaml or the default. Descriptions sit behind "i".
export function AutomationCard({ p }: { p: Project }) {
  const qc = useQueryClient()
  const m = useMutation({
    mutationFn: (action: `${AutomationKey}:${string}`) => api.action(p.slug, action),
    onSuccess: () => void qc.invalidateQueries({ queryKey: queryKeys.project(p.slug) }),
  })
  // The model switches have their own card (models.tsx).
  const settings = (p.settings ?? []).filter((s): s is Setting & { key: AutomationKey } => s.key in ABOUT)
  if (!settings.length) return null
  const val = (k: AutomationKey) => { const s = settings.find((x) => x.key === k); return s ? (ABOUT[k].values[s.value] ?? s.value) : null }
  const live = settings.filter((s) => s.source === "dashboard").length
  const busy = m.isPending || p.pending.some((r) => settings.some((s) => r.action.startsWith(`${s.key}:`)))
  return (
    <ExpandCard id={`automation:${p.slug}`} icon={SlidersHorizontal} title="Automation"
      summary={<>
        {val("merge_train") && <Chip icon={TrainFront}>train {val("merge_train")}</Chip>}
        {val("max_parallel_runs") && <Chip icon={Layers}>{val("max_parallel_runs")!.replace(/ \(.*\)$/, "")} parallel</Chip>}
        {val("verify_scope") && <Chip icon={FlaskConical}>tests {val("verify_scope")!.replace(/ \(.*\)$/, "")}</Chip>}
        {val("run_time_limit") && <Chip icon={Timer}>{val("run_time_limit")}</Chip>}
        {live > 0 && <Chip tone="primary">{live} set live</Chip>}
      </>}
      actions={busy ? <LoaderCircle className="size-4 animate-spin text-muted-foreground" aria-label="change requested" /> : null}
      bodyClassName="grid gap-1 py-2">
      <p className="flex flex-wrap items-center gap-1.5 pb-2 text-xs text-muted-foreground">
        <Zap className="size-3.5" />Applied at once; same as <code>adlc set {p.slug}</code>. adlc.yaml's autonomy section sets the project's defaults.
      </p>
      {settings.map((s) => {
        const about = ABOUT[s.key]
        const pending = p.pending.find((r) => r.action.startsWith(`${s.key}:`)) ??
          (m.isPending && m.variables?.startsWith(`${s.key}:`) ? { action: m.variables } : undefined)
        const Icon = about.icon
        return (
          <div key={s.key} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t py-2.5 first-of-type:border-t-0">
            <span className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"><Icon className="size-3.5" /></span>
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="text-sm font-medium">{about.title}</span>
              <Info>{about.what}</Info>
              {s.source !== "default" && (
                <Chip tone={s.source === "dashboard" ? "primary" : "default"} title={SOURCE[s.source]}>{s.source === "dashboard" ? "live" : s.source}</Chip>
              )}
              {s.source === "dashboard" && (
                <button type="button" className="text-xs text-muted-foreground hover:text-primary hover:underline disabled:opacity-50" disabled={!!pending}
                  title={`Back to the project setting: ${about.values[s.project] ?? s.project}`} onClick={() => m.mutate(`${s.key}:default`)}>
                  reset to {about.values[s.project] ?? s.project}
                </button>
              )}
            </span>
            <span className="flex items-center gap-2">
              {pending && <LoaderCircle className="size-4 animate-spin text-muted-foreground" aria-label="change requested" />}
              <span className="inline-flex max-w-full flex-wrap rounded-lg border bg-card p-0.5" role="radiogroup" aria-label={about.title}>
                {s.allowed.map((v) => (
                  <button key={v} type="button" role="radio" aria-checked={s.value === v} disabled={!!pending}
                    onClick={() => s.value !== v && m.mutate(`${s.key}:${v}`)}
                    className={cn("rounded-md px-2 py-0.5 text-xs whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed",
                      s.value === v && (v === "off" ? "bg-muted text-foreground" : "bg-primary text-primary-foreground hover:text-primary-foreground"))}>
                    {about.values[v] ?? v}
                  </button>
                ))}
              </span>
            </span>
          </div>
        )
      })}
      {m.isError && <p className="text-sm text-destructive">{(m.error as Error).message}</p>}
    </ExpandCard>
  )
}
