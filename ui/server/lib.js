// Pure helpers: reading the runner's files and turning `claude -p` stream-json into a narrative.
import fs from "node:fs"
import path from "node:path"
import http from "node:http"

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
export const RUN_FILE_RE = /^(\d+)-(\d{8}T\d{6}Z)\.jsonl$/
export const COMPONENTS = ["poller", "deployer", "rc"]

// "KEY=value" lines; quotes are stripped. Only the keys the dashboard shows are kept.
export function parseEnv(text) {
  const out = {}
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2")
  }
  return out
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return null }
}

export function mtime(file) {
  try { return fs.statSync(file).mtime.toISOString() } catch { return null }
}

// The last `n` lines of a text file without reading all of it.
export function tailLines(file, n, maxBytes = 512 * 1024) {
  let fd
  try {
    fd = fs.openSync(file, "r")
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString("utf8").split("\n")
    if (start > 0) lines.shift()
    if (lines.at(-1) === "") lines.pop()
    return lines.slice(-n)
  } catch {
    return []
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]|\r/g
export const stripAnsi = (s) => s.replace(ANSI, "")

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s ?? "")

function toolSummary(name, input = {}) {
  switch (name) {
    case "Agent": case "Task": return `${input.subagent_type ?? "agent"}: ${clip(input.description ?? input.prompt, 140)}`
    case "Bash": return clip(input.description || input.command, 160)
    case "Read": case "Write": case "Edit": case "NotebookEdit": return clip(input.file_path, 160)
    case "Grep": return clip(`${input.pattern ?? ""}${input.path ? ` in ${input.path}` : ""}`, 160)
    case "Glob": return clip(input.pattern, 160)
    case "Skill": return clip(input.skill, 80)
    case "TodoWrite": return `${(input.todos ?? []).length} todos`
    default: return ""
  }
}

// One stream-json line → zero or more narrative events.
export function eventsFromLine(line) {
  let j
  try { j = JSON.parse(line) } catch { return [] }
  const sub = Boolean(j.parent_tool_use_id)
  if (j.type === "system" && j.subtype === "init") {
    return [{ kind: "start", model: j.model ?? "", sub }]
  }
  if (j.type === "assistant") {
    const out = []
    for (const c of j.message?.content ?? []) {
      if (c.type === "text" && c.text?.trim()) out.push({ kind: "text", text: clip(c.text.trim(), 4000), sub })
      else if (c.type === "tool_use") out.push({ kind: "tool", tool: c.name, summary: toolSummary(c.name, c.input), sub })
    }
    return out
  }
  if (j.type === "result") {
    return [{
      kind: "result", sub, outcome: j.subtype ?? "", error: Boolean(j.is_error),
      costUsd: j.total_cost_usd ?? null, durationMs: j.duration_ms ?? null, turns: j.num_turns ?? null,
      text: clip(typeof j.result === "string" ? j.result : "", 2000),
    }]
  }
  return []
}

// Summary of a finished or running run log: start time from the file name, outcome from the
// last top-level result line.
export function runSummary(dir, file) {
  const m = file.match(RUN_FILE_RE)
  if (!m) return null
  const [, issue, ts] = m
  const started = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}Z`
  let result = null
  for (const line of tailLines(path.join(dir, file), 50).reverse()) {
    const ev = eventsFromLine(line).find((e) => e.kind === "result" && !e.sub)
    if (ev) { result = ev; break }
  }
  return { file, issue: Number(issue), started, updated: mtime(path.join(dir, file)), result }
}

// Summaries of runs whose log the poller has deleted, from its ledger (logs/runs-ledger.jsonl: one
// {"file","result"} line per deleted log). Logs still on disk (onDisk: their file names) and repeated lines count once.
export function ledgerSummaries(text, onDisk = new Set()) {
  const seen = new Set(onDisk)
  const out = []
  for (const line of String(text ?? "").split("\n")) {
    let j
    try { j = JSON.parse(line) } catch { continue }
    const m = typeof j?.file === "string" && j.file.match(RUN_FILE_RE)
    if (!m || seen.has(j.file)) continue
    seen.add(j.file)
    const ts = m[2]
    const started = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}Z`
    out.push({ file: j.file, issue: Number(m[1]), started, result: j.result ?? null })
  }
  return out
}

// All-time and last-30-days totals over run summaries (cost is API-equivalent; unfinished runs count as runs only).
// first: the earliest run's start, since "all time" only reaches back to the oldest log or ledger line.
export function runTotals(summaries, now = Date.now()) {
  const since = now - 30 * 24 * 3600 * 1000
  const t = { runs: 0, finished: 0, costUsd: 0, durationMs: 0, first: null, last30: { runs: 0, costUsd: 0 } }
  for (const s of summaries) {
    const recent = Date.parse(s.started) >= since
    t.runs++
    if (!t.first || s.started < t.first) t.first = s.started
    if (recent) t.last30.runs++
    if (!s.result) continue
    const cost = s.result.costUsd ?? 0
    t.finished++
    t.costUsd += cost
    t.durationMs += s.result.durationMs ?? 0
    if (recent) t.last30.costUsd += cost
  }
  return t
}

// ── Host stats ───────────────────────────────────────────────────────────────
// /proc/stat's first line: cumulative CPU jiffies (user nice system idle iowait irq softirq steal…).
export function procStat(text) {
  const f = (text.split("\n").find((l) => l.startsWith("cpu ")) ?? "").trim().split(/\s+/).slice(1).map(Number)
  if (f.length < 4 || f.some((n) => !Number.isFinite(n))) return null
  return { idle: f[3] + (f[4] ?? 0), total: f.slice(0, 8).reduce((a, b) => a + b, 0) }
}
// Busy share between two procStat samples, 0–100 (null until there are two).
export function cpuPct(prev, cur) {
  if (!prev || !cur || cur.total <= prev.total) return null
  return Math.round((1 - (cur.idle - prev.idle) / (cur.total - prev.total)) * 1000) / 10
}
// /proc/meminfo: used = total - available (page cache counts as free).
export function memInfo(text) {
  const kb = (k) => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1])
  const total = kb("MemTotal"), avail = kb("MemAvailable")
  if (!total || !Number.isFinite(avail)) return null
  return { totalGb: Math.round((total / 2 ** 20) * 10) / 10, usedPct: Math.round((1 - avail / total) * 1000) / 10 }
}
export const HOST_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
// A CI host's report, reduced to known numeric fields; null when it isn't one.
export function hostReport(b) {
  const num = (v, max) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : null)
  if (!b || typeof b !== "object") return null
  const r = {
    cpuPct: num(b.cpuPct, 100), load1: num(b.load1, 10_000), cores: num(b.cores, 4096),
    mem: b.mem && { totalGb: num(b.mem.totalGb, 1e6), usedPct: num(b.mem.usedPct, 100) },
    disk: b.disk && { freeGb: num(b.disk.freeGb, 1e7), totalGb: num(b.disk.totalGb, 1e7) },
  }
  if (r.disk && (r.disk.freeGb == null || r.disk.totalGb == null)) r.disk = null
  if (r.mem && (r.mem.totalGb == null || r.mem.usedPct == null)) r.mem = null
  return r.cpuPct == null && !r.disk ? null : r
}

// ── Job progress ─────────────────────────────────────────────────────────────
// Long jobs (test suites, app builds, e2e) run detached with adlc-bg: <log>, <log>.start (epoch s),
// <log>.exit (exit code) and <log>.cmd. These turn a log's text into what the Now tab shows: one segment
// per test tool invocation (vitest, jest, Playwright, Maestro, Gradle) with done/failed counts, the
// total when the tool has printed it, and the "<NAME>_EXIT=<n>" markers the agents put between steps.
const VITEST_RUN = /^\s*RUN\s+v\d[\w.-]*\s+(\S+)/
const VITEST_FILE = /^\s*(✓|❯|×|↓)\s+(?:\S+\s+)?\S+\.(?:test|spec)\.[cm]?[jt]sx?\s+\((\d+) tests?([^)]*)\)/
const VITEST_FILES = /^\s*Test Files\s+(.*)\((\d+)\)/
const DURATION = /^\s*Duration\s+([\d.]+)\s*(ms|s)\b/
const JEST_FILE = /^(PASS|FAIL)\s+\S+/
const JEST_SUITES = /^Test Suites:.*?(\d+) total/
const PW_START = /^\s*Running (\d+) tests? using/
const PW_TEST = /^\s*(✓|✘|-)\s+\d+\s+\[/
const PW_DONE = /^\s*(\d+) passed \(([\d.]+)(m?s|m)\)/
const MAESTRO_FLOW = /^\[(Passed|Failed|Skipped)\]\s+(.+?)(?:\s+\((?:[\dhms ]+)\))?$/
const MAESTRO_DONE = /^(\d+)\/(\d+) Flows? (Passed|Failed)/
const ATTEMPT = /^e2e-link: (\S+) (?:attempt \d+\/\d+ (PASS|FAIL)|FAILED after)/
// A project script that names its flows up front ("e2e-android: flows: a b c") and runs Maestro once per
// flow (" > Flow a", step lines ending in COMPLETED or FAILED).
const FLOW_LIST = /^(?:\d\d:\d\d:\d\d )?[\w-]+: flows: (.+)$/
const FLOW_START = /^\s*> Flow (\S+)/
const STEP_FAILED = /\.\.\. FAILED\s*$/
const LINK_RESULT = /^e2e-link: (\S+) (?:attempt \d+\/\d+ (PASS|FAIL)|FAILED after|DETERMINISTIC FAILURE)/
const GRADLE_TASK = /^> Task :/
const GRADLE_DONE = /^BUILD (SUCCESSFUL|FAILED)(?: in (.+))?/
const MARKER = /^([A-Z][A-Z0-9_]*_EXIT|EXIT_CODE)=(\d+)\b/
const JEST_TIME = /^Time:\s+([\d.]+)\s*s/

// "/srv/adlc/projects/diet/runs/427/apps/api" → "apps/api"
const relDir = (d) => d.replace(/^.*\/(?:runs\/\d+|\.claude\/worktrees\/[^/]+)\//, "").replace(/\/$/, "") || "."

// pnpm's recursive runs prefix every line with "<package> <script>: " and interleave packages run in
// parallel; each package keeps its own segment.
const PNPM_PREFIX = /^((?:@[\w.-]+\/)?[\w.-]+(?:\/[\w.-]+)*) ((?:test|e2e)[\w:-]*): ?(.*)$/
const NOISE = /^\((?:node:\d+|Use `node)/

export function jobProgress(text) {
  const segments = []
  const markers = []
  const curBy = new Map()   // stream (pnpm package, or "") → its current segment
  let last = ""
  let flows = null   // the named-flows segment, with per-flow bookkeeping
  const settle = (name, failed) => {
    if (!flows || !name || flows.settled.has(name)) return
    flows.settled.add(name); flows.seg.done++
    if (failed) flows.seg.failed++
  }
  for (const raw of text.split("\n")) {
    let line = stripAnsi(raw)
    let stream = ""
    const pm = line.match(PNPM_PREFIX)
    if (pm) { stream = pm[1]; line = pm[3] }
    if (line.trim() && !NOISE.test(line.trim())) last = `${stream ? `${stream}: ` : ""}${line.trim()}`
    let cur = curBy.get(stream) ?? null
    const open = (tool, label, extra = {}) => { cur = { tool, label, done: 0, failed: 0, total: null, finished: false, ...extra }; segments.push(cur); curBy.set(stream, cur); return cur }
    const ensure = (tool, label) => (cur && cur.tool === tool && !cur.finished ? cur : open(tool, stream || label))
    let m
    if ((m = line.match(FLOW_LIST))) {
      const names = m[1].trim().split(/\s+/)
      flows = { seg: open("maestro", "flows", { total: names.length }), settled: new Set(), cur: null, curFailed: false }
      continue
    }
    if (flows && !flows.seg.finished) {
      if ((m = line.match(FLOW_START))) {
        if (flows.cur && flows.cur !== m[1] && !flows.linkFlows?.has(flows.cur)) settle(flows.cur, flows.curFailed)
        if (flows.cur !== m[1]) flows.curFailed = false
        flows.cur = m[1]; flows.seg.current = m[1]
        continue
      }
      if (STEP_FAILED.test(line)) { flows.curFailed = true; continue }
      if ((m = line.match(LINK_RESULT))) {
        (flows.linkFlows ??= new Set()).add(m[1])
        if (m[2] === "PASS") settle(m[1], false)
        else if (!m[2]) settle(m[1], true)
        continue
      }
      if (MARKER.test(line) || /^ENVIRONMENTAL:/.test(line)) {
        if (flows.cur && !flows.linkFlows?.has(flows.cur)) settle(flows.cur, flows.curFailed)
        flows.seg.finished = true
      }
    }
    if ((m = line.match(VITEST_RUN))) open("vitest", relDir(m[1]))
    else if ((m = line.match(VITEST_FILE))) {
      const s = ensure("vitest", "tests")
      s.done++
      if (m[1] === "❯" || m[1] === "×" || /\d+ failed/.test(m[3])) s.failed++
    } else if ((m = line.match(VITEST_FILES)) && cur?.tool === "vitest") {
      cur.total = Number(m[2]); cur.failed = Number(m[1].match(/(\d+) failed/)?.[1] ?? cur.failed); cur.finished = true
      cur.done = cur.total
    } else if ((m = line.match(DURATION)) && cur?.tool === "vitest" && cur.finished) {
      cur.durationS = Math.round(Number(m[1]) / (m[2] === "ms" ? 1000 : 1))
    } else if ((m = line.match(JEST_FILE))) {
      const s = ensure("jest", "tests")
      s.done++
      if (m[1] === "FAIL") s.failed++
    } else if ((m = line.match(JEST_SUITES)) && cur?.tool === "jest") {
      cur.total = Number(m[1]); cur.done = cur.total; cur.finished = true
      cur.failed = Number(line.match(/(\d+) failed/)?.[1] ?? cur.failed)
    } else if ((m = line.match(JEST_TIME)) && cur?.tool === "jest" && cur.finished) {
      cur.durationS = Math.round(Number(m[1]))
    } else if ((m = line.match(PW_START))) open("playwright", "e2e", { total: Number(m[1]) })
    else if ((m = line.match(PW_TEST)) && cur?.tool === "playwright") {
      cur.done++
      if (m[1] === "✘") cur.failed++
    } else if ((m = line.match(PW_DONE)) && cur?.tool === "playwright") cur.finished = true
    else if ((m = line.match(MAESTRO_FLOW))) {
      const s = ensure("maestro", "flows")
      s.done++
      if (m[1] === "Failed") s.failed++
    } else if ((m = line.match(MAESTRO_DONE)) && cur?.tool === "maestro") {
      cur.total = Number(m[2]); cur.finished = true
    } else if ((m = line.match(ATTEMPT))) {
      const s = ensure("attempts", "flows with reseed")
      if (m[2] === "PASS") s.done++
      else if (!m[2]) { s.done++; s.failed++ }
      s.current = m[1]
    } else if (GRADLE_TASK.test(line)) ensure("gradle", "app build").done++
    else if ((m = line.match(GRADLE_DONE)) && cur?.tool === "gradle") {
      cur.finished = true
      if (m[1] === "FAILED") cur.failed = 1
      cur.took = m[2] ?? null
    } else if ((m = line.match(MARKER))) {
      markers.push({ name: m[1], code: Number(m[2]) })
      for (const c of curBy.values()) c.finished = true
    }
  }
  return { segments, markers, last: clip(last, 200) }
}

// "Read apps/mobile/app.json": the tool's name (Bash shows its command or description alone) and
// paths relative to the run's worktree (…/runs/<n>/, or a parallel subagent's …/.claude/worktrees/<name>/).
const WORKTREE = /(?:\/[^\s/'"]+)*\/(?:runs\/\d+|\.claude\/worktrees\/[^\s/'"]+)\//g
function stepLabel(name, input) {
  const s = toolSummary(name, input).replace(WORKTREE, "")
  return name === "Bash" ? s : `${name} ${s}`.trim()
}

// The step the run is on, from the end of its stream-json log: the subagent the lead is waiting for
// (Agent/Task call without a result yet), else the lead's own latest tool call. `doing` is that agent's
// latest tool call (a command, a file it edits), with `running` while it has no result yet.
export function currentStep(lines) {
  const open = new Map()   // Agent call id → step
  const calls = new Map()  // tool call id → its `doing`
  let lead = null
  for (const line of lines) {
    let j
    try { j = JSON.parse(line) } catch { continue }
    const parent = j.parent_tool_use_id ?? null
    if (j.type === "assistant") {
      for (const c of j.message?.content ?? []) {
        if (c.type !== "tool_use") continue
        const doing = { what: stepLabel(c.name, c.input), since: j.timestamp ?? null, running: true, ...(c.name === "Bash" ? { cmd: String(c.input?.command ?? "") } : {}) }
        calls.set(c.id, doing)
        if (parent) { const st = open.get(parent); if (st) st.doing = doing; continue }
        if (c.name === "Agent" || c.name === "Task") {
          open.set(c.id, { agent: String(c.input?.subagent_type ?? "agent").replace(/^adlc-core:/, ""), what: clip(c.input?.description ?? "", 140), since: j.timestamp ?? null, doing: null })
        } else lead = { agent: "lead", what: doing.what, since: doing.since, doing }
      }
    } else if (j.type === "user") {
      for (const c of j.message?.content ?? []) {
        if (c.type !== "tool_result") continue
        if (!parent) open.delete(c.tool_use_id)
        const d = calls.get(c.tool_use_id)
        if (d) d.running = false
      }
    }
  }
  const running = [...open.values()]
  const step = running.at(-1) ?? lead
  if (!step) return null
  if (step.agent === "lead") return { agent: "lead", what: step.what, since: step.since, doing: null }
  // Subagents the lead runs at the same time (e.g. implementers of one wave), oldest first.
  return running.length > 1 ? { ...step, parallel: running.map(({ agent, what, since, doing }) => ({ agent, what, since, doing })) } : step
}

// The phase a run is in, from state.json and the subagent running now. The lead writes state.json at
// phase boundaries and sometimes misses one (it went from verify to QA to review without a write), so
// a running agent whose phase comes later than the recorded one moves the phase on. Never back: a
// debugger fixing a failed verify, or the lead between agents, keeps the recorded phase.
const PHASE_ORDER = ["understand", "design", "tests", "build", "verify", "qa", "review", "release"]
const AGENT_PHASE = { "codebase-scout": "understand", "feature-architect": "design", "test-designer": "tests", implementer: "build",
  "build-runner": "verify", "qa-engineer": "qa", "code-reviewer": "review", "security-reviewer": "review", "release-manager": "release" }
export function runPhase(phase, step) {
  const p = String(phase ?? "").toLowerCase()
  if (/aborted|^rework-\d+$/.test(p)) return phase
  const i = PHASE_ORDER.findIndex((x) => p.startsWith(x))
  const at = i < 0 ? -1 : p.endsWith("-done") ? i + 1 : i
  const agents = step?.parallel ? step.parallel.map((a) => a.agent) : step ? [step.agent] : []
  const j = Math.max(-1, ...agents.map((a) => PHASE_ORDER.indexOf(AGENT_PHASE[a] ?? "")))
  return j > at ? PHASE_ORDER[j] : phase
}

// When a component started logging its current message: it repeats some on every loop (the deployer's
// "waiting for CI to publish <tag>" every 2 minutes), so the log's mtime says only when it last did.
// The timestamp of the first of the trailing lines with the same message, else null.
export function repeatedSince(lines) {
  const parse = (l) => /^(\S+Z) \[[\w-]+\] (.*)$/.exec(stripAnsi(l ?? "").trim())
  const tail = lines.filter((l) => parse(l))
  const last = parse(tail.at(-1))
  if (!last) return null
  let since = last[1]
  for (let i = tail.length - 2; i >= 0; i--) {
    const m = parse(tail[i])
    if (m[2] !== last[2]) break
    since = m[1]
  }
  return since
}

// The log a running command writes to: the last "> <path>.log" (or "&> …", "2>&1 >…") with a literal
// path, as the agents write their stage logs. Otherwise the last log it reads (a wait such as
// `until grep -q EXIT_CODE x.log`, `tail x.log`). Paths with variables ($L/…) can't be resolved.
export function commandLog(cmd) {
  const s = String(cmd ?? "")
  const m = [...s.matchAll(/(?:^|[\s;&|(])(?:&|\d)?>>?\s*([^\s;&|$()`'"]+\.log)\b/g)]
  if (m.length) return m.at(-1)[1]
  const r = [...s.matchAll(/(?:^|[\s;&|('"=])([^\s;&|$()`'"=]+\.log)(?=$|[\s;&|)'"])/g)]
  return r.length ? r.at(-1)[1] : null
}

// Build progress from the lead's log: implementer calls per task ("… T6 …" in the description), finished
// (a result came back) or still running. Retried tasks count once; a task is done once any call for it ended.
export function taskProgress(lines) {
  const calls = new Map()   // Agent call id → task
  const done = new Set(), running = new Set()
  for (const line of lines) {
    let j
    try { j = JSON.parse(line) } catch { continue }
    if (j.parent_tool_use_id) continue
    if (j.type === "assistant") {
      for (const c of j.message?.content ?? []) {
        if (c.type !== "tool_use" || (c.name !== "Agent" && c.name !== "Task")) continue
        if (!/implementer$/.test(String(c.input?.subagent_type ?? ""))) continue
        const t = String(c.input?.description ?? "").match(/\bT(\d+)\b/)
        if (t) { calls.set(c.id, `T${t[1]}`); running.add(`T${t[1]}`) }
      }
    } else if (j.type === "user") {
      for (const c of j.message?.content ?? []) {
        const t = c.type === "tool_result" && calls.get(c.tool_use_id)
        if (t) { done.add(t); running.delete(t) }
      }
    }
  }
  const byNum = (a, b) => Number(a.slice(1)) - Number(b.slice(1))
  return { done: [...done].sort(byNum), running: [...running].filter((t) => !done.has(t)).sort(byNum) }
}

// ── Control service ──────────────────────────────────────────────────────────
// One request to a project's control service (adlc-control) over its unix socket. When it answered:
// { reached: true, status, body }. Otherwise { reached: false, error }: "absent" when there's no socket
// (a runner from before the control service), "not running" when nothing listens on it, else the reason.
export function controlRequest(socketPath, method, urlPath, body, timeoutMs = 130_000) {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) return resolve({ reached: false, error: "absent" })
    const data = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request({ socketPath, method, path: urlPath, timeout: timeoutMs,
      headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} }, (res) => {
      let buf = ""
      res.setEncoding("utf8")
      res.on("data", (c) => { buf += c })
      res.on("end", () => {
        let parsed = null
        try { parsed = JSON.parse(buf) } catch { /* not JSON */ }
        resolve({ reached: true, status: res.statusCode, body: parsed })
      })
    })
    req.on("timeout", () => req.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })))
    req.on("error", (e) => resolve({ reached: false,
      error: e.code === "ENOENT" ? "absent" : e.code === "ECONNREFUSED" ? "not running" : e.code === "ETIMEDOUT" ? "timed out" : e.message }))
    if (data) req.write(data)
    req.end()
  })
}
