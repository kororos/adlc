import type { ModelSource, ModelStep, Project, RunModels, Setting } from "@/lib/api"

// The delivery steps a model can be chosen for, their agents and ADLC's own defaults (the agents'
// definitions, plugins/adlc-core/agents/*.md; the lead's is ADLC_LEAD_MODEL).
export const MODEL_STEPS: { key: ModelStep; title: string; agents: string; adlc: string }[] = [
  { key: "lead", title: "Lead", agents: "the delivery session", adlc: "sonnet" },
  { key: "understand", title: "Understand", agents: "codebase-scout, requirements-analyst", adlc: "haiku, opus" },
  { key: "design", title: "Design", agents: "feature-architect", adlc: "opus" },
  { key: "tests", title: "Tests", agents: "test-designer", adlc: "sonnet" },
  { key: "build", title: "Build", agents: "implementer, debugger", adlc: "sonnet (debugger: opus on its last attempt)" },
  { key: "verify", title: "Verify", agents: "build-runner", adlc: "haiku" },
  { key: "qa", title: "QA", agents: "qa-engineer", adlc: "sonnet" },
  { key: "review", title: "Review", agents: "code-reviewer, security-reviewer", adlc: "sonnet (code-reviewer: opus on high risk)" },
  { key: "release", title: "Release", agents: "release-manager", adlc: "haiku" },
]
export const MODELS = ["fable", "opus", "sonnet", "haiku"] as const

export const SOURCE_LABEL: Record<ModelSource, string> = {
  issue: "the issue's ADLC models", dashboard: "dashboard (adlc set)", "adlc.yaml": "adlc.yaml", adlc: "ADLC default",
}

// ADLC's default for a step, short ("haiku, opus") or with the escalations.
export function adlcDefault(step: ModelStep, leadModel: string | null | undefined, long = false) {
  const s = MODEL_STEPS.find((x) => x.key === step)!
  if (step === "lead") return leadModel || s.adlc
  return long ? s.adlc : s.adlc.replace(/ \(.*\)$/, "")
}

// What a step runs on for runs that start now (before an issue's own section), the way the poller
// resolves it: the dashboard's step, the dashboard's "all", adlc.yaml's step, adlc.yaml's all, ADLC's.
export type Resolved = { model: string; source: ModelSource }
export function resolveStep(p: Project, step: ModelStep, withLive = true): Resolved {
  const row = (k: string): Setting | undefined => p.settings?.find((s) => s.key === k)
  const live = (k: string) => { const r = row(k); return withLive && r?.source === "dashboard" ? r.value : "" }
  const yaml = (k: string) => row(k)?.project ?? ""
  for (const [v, source] of [[live(`model_${step}`), "dashboard"], [live("model_all"), "dashboard"],
    [yaml(`model_${step}`), "adlc.yaml"], [yaml("model_all"), "adlc.yaml"]] as const) {
    if (v) return { model: v, source }
  }
  return { model: "adlc", source: "adlc" }
}

// A model for display: "adlc" becomes the step's ADLC default.
export function modelText(step: ModelStep, model: string, leadModel: string | null | undefined, long = false) {
  return model === "adlc" ? adlcDefault(step, leadModel, long) : model
}

// The delivery agents, their step and ADLC's default (with its escalation, if any).
export const AGENTS: { name: string; step: ModelStep; adlc: string; escalation?: string }[] = [
  { name: "codebase-scout", step: "understand", adlc: "haiku" },
  { name: "requirements-analyst", step: "understand", adlc: "opus" },
  { name: "feature-architect", step: "design", adlc: "opus" },
  { name: "test-designer", step: "tests", adlc: "sonnet" },
  { name: "implementer", step: "build", adlc: "sonnet" },
  { name: "debugger", step: "build", adlc: "sonnet", escalation: "opus on its last attempt" },
  { name: "build-runner", step: "verify", adlc: "haiku" },
  { name: "qa-engineer", step: "qa", adlc: "sonnet" },
  { name: "code-reviewer", step: "review", adlc: "sonnet", escalation: "opus on high risk" },
  { name: "security-reviewer", step: "review", adlc: "sonnet" },
  { name: "release-manager", step: "release", adlc: "haiku" },
]

export type AgentModel = { name: string; model: string; source: ModelSource; escalation?: string }
// Each agent of a step and the model a run gives it: the agent's own choice (an issue can name it), the
// step's, else ADLC's default with its escalation. Without the poller's record (runs started before it
// wrote one), the lead's own `models` record from state.json.
export function stepAgents(step: ModelStep, rm: RunModels | null | undefined, legacy?: Record<string, string> | null): AgentModel[] {
  return AGENTS.filter((a) => a.step === step).map((a) => {
    const own = rm?.agents.find((x) => x.key === a.name)
    if (own) return { name: a.name, model: own.model, source: own.source }
    const st = rm?.steps.find((x) => x.key === step)
    if (st && st.model !== "adlc") return { name: a.name, model: st.model, source: st.source }
    const lg = legacy?.[a.name] ?? legacy?.[step]
    if (!rm && lg) return { name: a.name, model: lg, source: "issue" }
    return { name: a.name, model: a.adlc, source: "adlc", escalation: a.escalation }
  })
}
