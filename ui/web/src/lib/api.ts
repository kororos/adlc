// Typed access to the dashboard server. Everything is same-origin; actions send the
// x-adlc-request header the server requires (CSRF protection).
import { notify } from "@/components/action-toast"

export type QueueState = "owner" | "ready" | "queued" | "in-progress" | "pr-open" | "needs-info" | "blocked" | "needs-human-review"

export type QueueItem = {
  rank: number
  number: number
  title: string
  url: string
  state: QueueState
  milestone: string
  blockers: { number: number; owner: boolean }[]
  unblocks: number
  priority?: boolean   // "run next" (label adlc:priority): first in line once a run slot is free
  regression?: boolean // adlc:regression: main or the nightly is broken; runs right after "run next"
  rework?: boolean     // has an open agent PR: a run is a rework (conflicts, failed checks, review)
  epic?: number | null // parent epic
  epicFirst?: boolean  // its epic (or the epic above) has "run next"
  assignees: string[]
}

export type EpicItem = {
  number: number
  title: string
  url: string
  milestone: string
  priority: boolean   // "run next": its startable sub-issues go first
  total: number       // sub-issues, and how many are closed
  completed: number
  ready: number
  parent?: number | null  // the epic above, for a sub-epic
  subs?: EpicSub[] | null // all sub-issues, closed ones included (null: not fetched)
}

export type EpicSub = {
  number: number
  title: string
  url: string
  // the pipeline state; done = closed, epic = a sub-epic, untracked = no ADLC label, flaky/regression/spike = triage
  state: QueueState | "done" | "epic" | "untracked" | "flaky" | "regression" | "spike"
  closedAt: string | null
  rank: number | null     // position in the queue
  blockers: number[]
  pr: { number: number; url: string } | null
  priority: boolean
  total?: number          // sub-epics: their progress
  completed?: number
}

export type TriageItem = {
  number: number
  title: string
  url: string
  kind: "flaky" | "regression" | "spike" | "untracked"   // untracked: open, but no ADLC label at all
  created: string
  milestone: string
  blockers: number[]
  lastComment: { author: string; at: string; url: string; body: string } | null
}

export type AttentionItem = QueueItem & {
  lastComment: { author: string; at: string; url: string; body: string } | null
}

export type PullRequest = {
  number: number
  title: string
  url: string
  draft: boolean
  createdAt: string
  author: string
  reviewDecision: string | null
  mergeState: string
  labels: string[]
  closes: number[]
  checks: "SUCCESS" | "FAILURE" | "PENDING" | "ERROR" | "EXPECTED" | null
}

export type CiRole = "test" | "publish" | "kvm" | "self-hosted" | "github"

export type CiJob = {
  name: string
  status: "queued" | "in_progress" | "completed" | "waiting" | "pending" | "requested"
  conclusion: string | null
  url: string
  queuedAt: string | null
  startedAt: string | null
  completedAt: string | null
  runner: string | null
  role: CiRole | null
  host: string | null   // CI-only host that ran it (null: the main ADLC host)
  labels: string[]
}

export type CiRun = {
  id: number
  workflow: string
  title: string
  branch: string
  event: string
  sha: string
  pr: number | null
  url: string
  status: string
  conclusion: string | null
  createdAt: string
  startedAt: string | null
  updatedAt: string
  jobs: CiJob[]
}

export type AutomationKey = "merge_train" | "ci_auto_rework" | "keep_prs_current" | "rework_first" | "max_open_prs" | "update_before_merge" | "verify_scope" | "max_parallel_runs" | "ci_one_pr" | "run_time_limit"
// The model switches: model_all and one per delivery step (lib/models.ts).
export type ModelStep = "lead" | "understand" | "design" | "tests" | "build" | "verify" | "qa" | "review" | "release"
export type ModelKey = "model_all" | `model_${ModelStep}`
export type SettingKey = AutomationKey | ModelKey
// value/project: "" when nothing sets a model switch (the step falls back to the next level).
export type Setting = { key: SettingKey; value: string; source: "dashboard" | "env" | "adlc.yaml" | "default"; project: string; allowed: string[] }
export type ProjectAction = "pause" | "resume" | "run_nightly" | `${SettingKey}:${string}` | `models:${string}` | `prioritize:${number}` | `deprioritize:${number}` | `start:${number}`

export type MergeTrainStatus =
  | "queued" | "updating" | "checks" | "ready" | "merged" | "agent" | "conflicts" | "checking"
  | "failed" | "blocked" | "needs-reapproval" | "changes-requested" | "hold" | "needs-you" | "issue-closed"
export type MergeTrain = {
  mode: "on" | "dry-run"
  updated: string
  prs: { pr: number; issue: number; title?: string; status: MergeTrainStatus; detail: string }[]
}

export type Snapshot = {
  generatedAt: string
  repo: string
  counts: Partial<Record<QueueState, number>>
  queue: QueueItem[]
  wip?: { openPrs: number; max: number | null; held: boolean }   // new issues wait while held
  // Issues opened by agents or the nightly (flaky, regression, spike) without a pipeline state: you decide.
  triage?: TriageItem[]
  epics?: EpicItem[]
  cyclic: number[]
  attention: AttentionItem[]
  pullRequests: PullRequest[]
  actions?: { generatedAt: string; runs: CiRun[]; error?: string }
}

export type RunResult = {
  outcome: string
  error: boolean
  costUsd: number | null
  durationMs: number | null
  turns: number | null
  text: string
}

export type RunTotals = { runs: number; finished: number; costUsd: number; durationMs: number; first: string | null; last30: { runs: number; costUsd: number } }

export type Run = { file: string; issue: number; started: string; updated: string | null; result: RunResult | null }

export type Host = {
  name: string
  role: "main" | "ci"
  at: string
  stale: boolean
  cpuPct: number | null
  load1?: number | null
  cores?: number | null
  mem?: { totalGb: number; usedPct: number } | null
  disk?: { freeGb: number; totalGb: number } | null
}

export type Component = "poller" | "deployer" | "rc"

export type Disk = { freeGb: number; totalGb: number; minFreeGb: number; warnPct: number }

// What an active run is doing now (project detail only): the subagent it waits for, and its long jobs
// (adlc-bg logs) with counts parsed per test tool.
export type StepDoing = { what: string; since: string | null; running: boolean }
export type RunStep = { agent: string; what: string; since: string | null
  // subagents running at the same time (e.g. one wave's implementers), oldest first
  parallel?: { agent: string; what: string; since: string | null; doing: StepDoing | null }[]
  doing?: {
  what: string; since: string | null; running: boolean
  // the log the running command writes to, followed live
  log?: { name: string; segments: JobSegment[]; markers: { name: string; code: number }[]; last: string; updated: string | null }
} | null }
export type JobSegment = {
  tool: "vitest" | "jest" | "playwright" | "maestro" | "attempts" | "gradle"
  label: string
  done: number
  failed: number
  total: number | null
  finished: boolean
  durationS?: number
  took?: string | null
  current?: string
  expected?: { total: number; durationS: number | null }
}
export type Job = {
  name: string
  started: string
  ended: string | null
  exitCode: number | null
  cmd: string
  segments: JobSegment[]
  markers: { name: string; code: number }[]
  last: string
}
// The design's tasks and which ones the implementers finished (build progress).
export type RunTasks = { total: number; done: string[]; running: string[] }
export type ActiveRun = { issue: number; title: string; run: Run | null; progress: RunProgress | null; models?: RunModels | null; step?: RunStep | null; jobs?: Job[]; tasks?: RunTasks | null }
// The models the poller resolved when the run started: every step's (model "adlc" = its agents' own
// defaults) and where it came from; agents the issue named by name.
export type ModelSource = "issue" | "dashboard" | "adlc.yaml" | "adlc"
export type RunModels = {
  steps: { key: ModelStep; model: string; source: ModelSource }[]
  agents: { key: string; model: string; source: ModelSource }[]
  ignored: string[]
  leadDefault: string | null
}

export type RunProgress = { phase: string; rework?: number | null; risk: "low" | "medium" | "high" | null; scope?: "affected" | "auto" | "full" | null; tasks: number | null; models?: Record<string, string> | null }

export type ProjectSummary = {
  slug: string
  repo: string
  paused: boolean
  backoffUntil: string | null
  pending: { action: string; at: string }[]
  active: ActiveRun[]
  counts: Snapshot["counts"] | null
  snapshotAt: string | null
  attention: number
  reviews: number
  ciRunning: number
}

export type Project = Omit<ProjectSummary, "counts" | "snapshotAt" | "attention" | "reviews" | "ciRunning"> & {
  baseDomain: string
  loggedIn: boolean
  devDeployed: string | null
  dockerUsage: { text: string; updated: string } | null
  mergeTrain: MergeTrain | null
  devMissingSecrets: { tag: string; since: string; missing: { name: string; path: string; hint: string; commit?: string; title?: string; pr?: number }[] } | null
  settings: Setting[] | null
  leadModel: string | null   // ADLC_LEAD_MODEL: the lead's ADLC default
  nightly: Nightly | null
  // heartbeat: the poller's, rewritten at every step of its loop (step: the step it was last in).
  health: Record<Component, { updated: string | null; last: string; lastSince?: string | null; heartbeat?: { at: string; step: string } }>
  snapshot: Snapshot | null
  // The last GitHub snapshot refresh failed: `snapshot` is the last good one.
  snapshotError: { at: string | null; error: string } | null
}

// The project's nightly workflow: how the runner can start it, and its latest run.
export type Nightly = {
  workflow: string
  trigger: "repository_dispatch" | "workflow_dispatch" | "none"
  requested: string | null
  last: { databaseId: number; status: string; conclusion: string; event: string; createdAt: string; updatedAt: string; url: string } | null
}

export type RunEvent =
  | { kind: "start"; model: string; sub: boolean }
  | { kind: "text"; text: string; sub: boolean }
  | { kind: "tool"; tool: string; summary: string; sub: boolean }
  | ({ kind: "result"; sub: boolean } & RunResult)

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function request<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: {
      ...(method === "POST" ? { "x-adlc-request": "1" } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data.error ?? (Array.isArray(data.messages) ? data.messages.join("\n") : undefined) ?? res.statusText)
  return data as T
}

// What the control service answers: the action applied (ok) or not, with its log lines and the new state.
// queued: an older runner without a control service got a request file instead.
export type ActionResult = { ok: boolean; action?: string; messages?: string[]; queued?: boolean; state?: { paused: boolean; settings: Setting[] } }
async function runAction(slug: string, action: ProjectAction): Promise<ActionResult> {
  try {
    const r = await request<ActionResult>("POST", `/api/projects/${slug}/actions`, { action })
    const text = r.messages?.join("\n") || (r.ok ? "Done" : "Not done")
    notify(r.queued ? "queued" : r.ok ? "ok" : "error", text)
    if (!r.ok) throw new ApiError(422, text)
    return r
  } catch (e) {
    if (e instanceof ApiError && e.status === 422) throw e
    notify("error", e instanceof Error ? e.message : String(e))
    throw e
  }
}

export const api = {
  session: () => request<{ authenticated: boolean; configured: boolean }>("GET", "/api/session"),
  login: (token: string) => request<{ ok: true }>("POST", "/api/login", { token }),
  logout: () => request<{ ok: true }>("POST", "/api/logout"),
  projects: () => request<ProjectSummary[]>("GET", "/api/projects"),
  project: (slug: string) => request<Project>("GET", `/api/projects/${slug}`),
  runs: (slug: string) => request<Run[]>("GET", `/api/projects/${slug}/runs?limit=100`),
  runTotals: (slug: string) => request<RunTotals>("GET", `/api/projects/${slug}/runs/totals`),
  disk: () => request<Disk | null>("GET", "/api/disk"),
  hosts: () => request<Host[]>("GET", "/api/hosts"),
  version: () => request<{ commit: string | null }>("GET", "/api/version"),
  action: (slug: string, action: ProjectAction) => runAction(slug, action),
}

export const queryKeys = {
  session: ["session"] as const,
  projects: ["projects"] as const,
  project: (slug: string) => ["project", slug] as const,
  runs: (slug: string) => ["runs", slug] as const,
  runTotals: (slug: string) => ["runs", slug, "totals"] as const,
  disk: ["disk"] as const,
  hosts: ["hosts"] as const,
  version: ["version"] as const,
}
