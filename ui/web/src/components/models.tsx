import { useMutation, useQueryClient } from "@tanstack/react-query"
import { BrainCircuit, Cpu, LoaderCircle, Sparkles, Zap } from "lucide-react"
import { useState } from "react"
import { Chip, ExpandCard, Info } from "@/components/expand"
import { api, queryKeys, type ModelKey, type ModelStep, type Project, type Setting } from "@/lib/api"
import { MODELS, MODEL_STEPS, adlcDefault, modelText, resolveStep, type Resolved } from "@/lib/models"
import { cn } from "@/lib/utils"

type ModelAction = `${ModelKey}:${string}` | `models:${string}`

// The models for delivery runs that start from now on: one for every step, or one per step. Collapsed
// to a one-line summary; an issue's own "## ADLC models" section still wins for that issue.
export function ModelsCard({ p }: { p: Project }) {
  const qc = useQueryClient()
  const m = useMutation({
    mutationFn: (action: ModelAction) => api.action(p.slug, action),
    onSuccess: () => void qc.invalidateQueries({ queryKey: queryKeys.project(p.slug) }),
  })
  const row = (k: ModelKey): Setting | undefined => p.settings?.find((s) => s.key === k)
  const liveSteps = MODEL_STEPS.filter((s) => row(`model_${s.key}`)?.source === "dashboard")
  const [perStep, setPerStep] = useState(liveSteps.length > 0)
  if (!row("model_all")) return null   // a runner without the model switches yet
  const busy = m.isPending || p.pending.some((r) => r.action.startsWith("model"))
  const now = MODEL_STEPS.map((s) => ({ ...s, ...resolveStep(p, s.key) }))
  const allLive = row("model_all")?.source === "dashboard" ? row("model_all")!.value : ""
  // One for all → drop the steps' own choices (keeping the "all" one).
  const toOneForAll = () => { setPerStep(false); if (liveSteps.length) m.mutate(`models:${allLive || "default"}`) }
  const chips = summaryChips(now, p.leadModel)
  return (
    <ExpandCard id={`models:${p.slug}`} icon={BrainCircuit} title="Models for new runs" summary={chips}
      actions={busy ? <LoaderCircle className="size-4 animate-spin text-muted-foreground" aria-label="change requested" /> : null}
      bodyClassName="grid gap-3">
      <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <Zap className="size-3.5" />For runs that start after a change; an issue's own section wins.
        <Info>Applies to delivery runs that start after the change (a rework is a new run); a running one keeps its models.
          An issue's <code>## ADLC models</code> section wins for that issue. Same as <code>adlc set {p.slug} model_&lt;step&gt;</code>;
          the project's own choice is adlc.yaml's <code>models:</code>. Choosing a model for a step replaces ADLC's escalations for its agents
          (the debugger on its last attempt, code review on high risk).</Info>
      </p>
      <Segmented label="Choose" value={perStep ? "step" : "all"} disabled={busy}
        options={[["all", "One for every step"], ["step", "Per step"]]}
        onChange={(v) => (v === "all" ? toOneForAll() : setPerStep(true))} />
      {!perStep ? (
        <div className="rounded-lg border">
          <ModelRow p={p} k="model_all" title="Every step" sub="the lead and every agent" fallback={projectAll(p)}
            disabled={busy} onPick={(v) => m.mutate(`models:${v}`)} />
        </div>
      ) : (
        <div className="grid min-w-0 gap-0 divide-y rounded-lg border">
          <ModelRow p={p} k="model_all" title="Every step not set below" sub="" fallback={projectAll(p)}
            disabled={busy} onPick={(v) => m.mutate(`model_all:${v}`)} />
          {MODEL_STEPS.map((s) => (
            <ModelRow key={s.key} p={p} k={`model_${s.key}`} title={s.title} sub={s.agents} step={s.key}
              fallback={stepFallback(p, s.key)} disabled={busy} onPick={(v) => m.mutate(`model_${s.key}:${v}`)} />
          ))}
        </div>
      )}
      {m.isError && <p className="text-sm text-destructive">{(m.error as Error).message}</p>}
    </ExpandCard>
  )
}

// One switch: "default" drops the dashboard's choice (back to the fallback shown), "adlc" forces ADLC's.
function ModelRow({ p, k, title, sub, step, fallback, disabled, onPick }: {
  p: Project; k: ModelKey; title: string; sub: string; step?: ModelStep; fallback: string; disabled: boolean; onPick: (v: string) => void
}) {
  const r = p.settings?.find((s) => s.key === k)
  const value = r?.source === "dashboard" ? r.value : "default"
  const adlc = step ? `ADLC default (${adlcDefault(step, p.leadModel, true)})` : "ADLC defaults (each agent its own)"
  return (
    <div className="grid min-w-0 gap-1.5 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        {sub && <p className="truncate text-xs text-muted-foreground">{sub}</p>}
      </div>
      <select aria-label={`Model: ${title}`} disabled={disabled} value={value}
        onChange={(e) => onPick(e.target.value)}
        className={cn("h-8 w-full min-w-0 rounded-md border bg-card px-2 text-sm disabled:opacity-50 sm:w-72", value !== "default" && "border-primary text-primary")}>
        <option value="default">Default: {fallback}</option>
        {MODELS.map((x) => <option key={x} value={x}>{x}</option>)}
        <option value="adlc">{adlc}</option>
      </select>
    </div>
  )
}

function Segmented({ label, value, options, disabled, onChange }: {
  label: string; value: string; options: [string, string][]; disabled: boolean; onChange: (v: string) => void
}) {
  return (
    <div className="inline-flex w-fit rounded-lg border bg-card p-0.5" role="radiogroup" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} disabled={disabled}
          onClick={() => value !== v && onChange(v)}
          className={cn("rounded-md px-2.5 py-1 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed",
            value === v && "bg-primary text-primary-foreground hover:text-primary-foreground")}>
          {text}
        </button>
      ))}
    </div>
  )
}

// What "Default" means for a row: the next level down, without this row's own dashboard choice.
function projectAll(p: Project) {
  const y = p.settings?.find((s) => s.key === "model_all")?.project
  return y ? (y === "adlc" ? "ADLC's (adlc.yaml)" : `${y} (adlc.yaml)`) : "each step's own"
}
function stepFallback(p: Project, step: ModelStep) {
  const all = p.settings?.find((s) => s.key === "model_all")
  const r: Resolved = all?.source === "dashboard" && all.value ? { model: all.value, source: "dashboard" } : resolveStep(p, step, false)
  const where = r.source === "dashboard" ? "every step" : r.source === "adlc.yaml" ? "adlc.yaml" : "ADLC"
  return `${modelText(step, r.model, p.leadModel)} (${where})`
}

// The summary line: one chip per model in use, with the steps on it.
function summaryChips(steps: ({ key: ModelStep; title: string } & Resolved)[], leadModel: string | null) {
  const live = steps.some((s) => s.source === "dashboard")
  const custom = steps.filter((s) => s.model !== "adlc")
  const where = live ? <Chip tone="primary">set live</Chip> : steps.some((s) => s.source === "adlc.yaml") ? <Chip>adlc.yaml</Chip> : null
  if (!custom.length) return <><Chip icon={Sparkles}>ADLC's defaults</Chip>{where}</>
  const byModel = new Map<string, string[]>()
  for (const s of custom) byModel.set(modelText(s.key, s.model, leadModel), [...(byModel.get(modelText(s.key, s.model, leadModel)) ?? []), s.title])
  return <>
    {[...byModel].map(([model, titles]) => (
      <Chip key={model} icon={Cpu} tone="primary" title={titles.join(", ")}>{model} · {titles.length === steps.length ? "every step" : titles.length > 3 ? `${titles.length} steps` : titles.join(", ")}</Chip>
    ))}
    {custom.length < steps.length && <Chip icon={Sparkles}>rest: ADLC's</Chip>}
    {where}
  </>
}
