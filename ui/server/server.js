// ADLC dashboard server.
//
// Reads the runners' files READ-ONLY (state, logs, the GitHub snapshot the poller writes) and
// never holds GitHub or Claude credentials or the Docker socket. Actions (pause, switches, run next…)
// go to each project's control service over its unix socket, which applies them at once; an older
// runner without one gets a request file its poller applies.
//
//   ADLC_DATA        /data: config/ (ro), projects/ (ro), ui/ (request files, token), run/<slug>/control.sock
//   ADLC_UI_TOKEN    login token file (default $ADLC_DATA/ui/token), created by `adlc ui`
//   ADLC_UI_HOSTS    extra Host names allowed for actions, e.g. adlc.example.com (reverse proxy)
//   PORT             default 8080
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { fileURLToPath } from "node:url"
import Fastify from "fastify"
import fastifyStatic from "@fastify/static"
import { COMPONENTS, HOST_RE, controlRequest, RUN_FILE_RE, SLUG_RE, commandLog, repeatedSince, runPhase, cpuPct, currentStep, taskProgress, eventsFromLine, jobProgress, hostReport, ledgerSummaries, memInfo, mtime, parseEnv, procStat, readJson, runSummary, runTotals, stripAnsi, tailLines } from "./lib.js"

const DATA = process.env.ADLC_DATA ?? "/data"
const TOKEN_FILE = process.env.ADLC_UI_TOKEN ?? path.join(DATA, "ui", "token")
const EXTRA_HOSTS = (process.env.ADLC_UI_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "public")
// Pause/resume, and the automation switches (applied by the poller; "default" = back to adlc.yaml).
const SWITCHES = {
  merge_train: ["on", "dry-run", "off"], ci_auto_rework: ["on", "off"], keep_prs_current: ["on", "off"],
  rework_first: ["on", "off"], max_open_prs: ["off", "2", "3", "4", "5", "6", "8"],
  update_before_merge: ["always", "overlap"], verify_scope: ["affected", "auto", "full"],
  max_parallel_runs: ["1", "2", "3", "4"], ci_one_pr: ["on", "off"],
  run_time_limit: ["4h", "6h", "off"],
}
// The model switches (Health → Models): model_all and one per delivery step; "adlc" = ADLC's default.
// models:<v> sets every step at once (model_all, and drops the steps' own).
const MODEL_STEPS = ["lead", "understand", "design", "tests", "build", "verify", "qa", "review", "release"]
const MODEL_VALUES = ["adlc", "fable", "opus", "sonnet", "haiku"]
for (const k of ["all", ...MODEL_STEPS]) SWITCHES[`model_${k}`] = MODEL_VALUES
const ACTIONS = new Set(["pause", "resume", "run_nightly",
  ...Object.entries(SWITCHES).flatMap(([k, vs]) => [...vs, "default"].map((v) => `${k}:${v}`)),
  ...[...MODEL_VALUES, "default"].map((v) => `models:${v}`)])

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, trustProxy: true, bodyLimit: 16 * 1024 })

// ── Auth: one shared login token; the session cookie is an HMAC of it, so rotating the token
//    (adlc ui token --rotate) signs everyone out.
const token = () => { try { return fs.readFileSync(TOKEN_FILE, "utf8").trim() } catch { return "" } }
const sessionValue = (t) => crypto.createHmac("sha256", t).update("adlc-ui-session-v1").digest("hex")
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
const cookie = (req, name) => {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=")
    if (k === name) return decodeURIComponent(v.join("="))
  }
  return ""
}
const authed = (req) => { const t = token(); return Boolean(t) && safeEq(cookie(req, "adlc_ui"), sessionValue(t)) }
const setSession = (req, reply, value, maxAge) => {
  const secure = req.protocol === "https" ? "; Secure" : ""
  reply.header("set-cookie", `adlc_ui=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`)
}

const attempts = new Map() // ip → { n, reset }
function rateLimited(ip) {
  const now = Date.now()
  const a = attempts.get(ip) ?? { n: 0, reset: now + 15 * 60_000 }
  if (now > a.reset) { a.n = 0; a.reset = now + 15 * 60_000 }
  a.n += 1
  attempts.set(ip, a)
  return a.n > 10
}

app.addHook("onSend", async (req, reply) => {
  reply.header("x-content-type-options", "nosniff")
  reply.header("referrer-policy", "same-origin")
  // media-src: the Field Guide's video tutorial streams from the ADLC repo's GitHub release (github.com
  // redirects the download to release-assets.githubusercontent.com). Video only; nothing else leaves the host.
  reply.header("content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self' https://github.com https://release-assets.githubusercontent.com https://objects.githubusercontent.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
})

app.addHook("onRequest", async (req, reply) => {
  if (!req.url.startsWith("/api/")) return
  if (req.method !== "GET" && req.method !== "HEAD") {
    // CSRF: a custom header can't be sent cross-site without CORS (which we never allow), and
    // the Origin, when present, must be this host.
    if (req.headers["x-adlc-request"] !== "1") return reply.code(403).send({ error: "missing x-adlc-request header" })
    const origin = req.headers.origin
    if (origin) {
      let host = ""
      try { host = new URL(origin).host.toLowerCase() } catch { return reply.code(403).send({ error: "bad origin" }) }
      const hosts = [String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").toLowerCase(), ...EXTRA_HOSTS]
      if (!hosts.some((h) => h && (h === host || h.split(":")[0] === host.split(":")[0]))) {
        return reply.code(403).send({ error: "cross-origin request refused" })
      }
    }
  }
  if (req.url === "/api/session" || req.url === "/api/login") return
  if (req.url.startsWith("/api/host-reports/")) return // a CI host's own token, checked by the route
  if (!authed(req)) return reply.code(401).send({ error: "sign in required" })
})

app.get("/api/session", async (req) => ({ authenticated: authed(req), configured: Boolean(token()) }))

app.post("/api/login", async (req, reply) => {
  if (rateLimited(req.ip)) return reply.code(429).send({ error: "too many attempts; try again in 15 minutes" })
  const t = token()
  const given = String(req.body?.token ?? "").trim()
  if (!t || !given || !safeEq(sessionValue(given), sessionValue(t))) return reply.code(401).send({ error: "wrong token" })
  attempts.delete(req.ip)
  setSession(req, reply, sessionValue(t), 60 * 60 * 24 * 30)
  return { ok: true }
})

app.post("/api/logout", async (req, reply) => { setSession(req, reply, "", 0); return { ok: true } })

// ── Projects ─────────────────────────────────────────────────────────────────
function projects() {
  const dir = path.join(DATA, "config")
  let files = []
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".env")) } catch { /* no projects yet */ }
  return files.map((f) => f.slice(0, -4)).filter((s) => SLUG_RE.test(s)).sort().map((slug) => {
    const env = parseEnv(fs.readFileSync(path.join(dir, `${slug}.env`), "utf8"))
    return { slug, repo: env.ADLC_REPO ?? "", baseDomain: env.ADLC_BASE_DOMAIN ?? "" }
  })
}
const project = (slug) => (SLUG_RE.test(slug) ? projects().find((p) => p.slug === slug) : undefined)
const pdir = (slug, ...p) => path.join(DATA, "projects", slug, ...p)

function runs(slug, limit = 50) {
  const dir = pdir(slug, "logs", "runs")
  let files = []
  try { files = fs.readdirSync(dir).filter((f) => RUN_FILE_RE.test(f)) } catch { /* none */ }
  files.sort((a, b) => b.split("-")[1].localeCompare(a.split("-")[1]))
  return files.slice(0, limit).map((f) => cachedSummary(dir, f)).filter(Boolean)
}

// A finished run's log no longer changes, so its summary is kept until the file's mtime moves.
const summaryCache = new Map()
function cachedSummary(dir, f) {
  const file = path.join(dir, f)
  let m = 0
  try { m = fs.statSync(file).mtimeMs } catch { return null }
  const hit = summaryCache.get(file)
  if (hit && hit.m === m) return hit.s
  const s = runSummary(dir, f)
  summaryCache.set(file, { m, s })
  return s
}

// ── What an active run is doing (Now tab) ────────────────────────────────────
// Long jobs run detached with adlc-bg in the run's worktree: reports/logs/<name>.log plus .start (epoch s),
// .exit (exit code) and .cmd. Their progress is parsed from the log (counts per test tool), and finished
// suites in any run's logs give the expected size and duration of the next run of the same suite.
const logsDir = (slug, n) => pdir(slug, "runs", String(n), ".adlc", "runs", String(n), "reports", "logs")
const readText = (f, max = 20 * 2 ** 20) => tailLines(f, Infinity, max).join("\n")
const progressCache = new Map()
function logProgress(file) {
  let m = 0
  try { m = fs.statSync(file).mtimeMs } catch { return null }
  const hit = progressCache.get(file)
  if (hit && hit.m === m) return hit.p
  const p = jobProgress(readText(file))
  progressCache.set(file, { m, p })
  return p
}
// "10m 21s" / "1h 2m 3s" / "45s" (Gradle) → seconds.
const tookSeconds = (t) => {
  if (!t) return null
  const g = (u) => Number(t.match(new RegExp(`(\\d+)\\s*${u}`))?.[1] ?? 0)
  const s = g("h") * 3600 + g("m(?!s)") * 60 + g("s")
  return s || null
}
// Largest finished run of each suite ("vitest apps/api") in the last 14 days: usually the whole suite.
const historyCache = new Map()
function suiteHistory(slug) {
  const hit = historyCache.get(slug)
  if (hit && Date.now() - hit.at < 60_000) return hit.h
  const h = new Map()
  const since = Date.now() - 14 * 24 * 3600 * 1000
  let runDirs = []
  try { runDirs = fs.readdirSync(pdir(slug, "runs")).filter((d) => /^\d+$/.test(d)) } catch { /* none */ }
  for (const n of runDirs) {
    let files = []
    try { files = fs.readdirSync(logsDir(slug, n)).filter((f) => f.endsWith(".log")) } catch { continue }
    for (const f of files) {
      const file = path.join(logsDir(slug, n), f)
      try { if (fs.statSync(file).mtimeMs < since) continue } catch { continue }
      for (const s of logProgress(file)?.segments ?? []) {
        // A finished Gradle build: its task count (up-to-date tasks are listed too) and "BUILD … in 10m 21s".
        const total = s.tool === "gradle" ? (s.failed ? 0 : s.done) : s.total
        if (!s.finished || !total) continue
        const durationS = s.tool === "gradle" ? tookSeconds(s.took) : s.durationS ?? null
        const key = `${s.tool} ${s.label}`
        if (!h.has(key) || h.get(key).total < total) h.set(key, { total, durationS })
      }
    }
  }
  historyCache.set(slug, { at: Date.now(), h })
  return h
}
// Test files in a package of the run's worktree (vitest/jest naming), when no earlier run of the suite
// tells its size: what a whole-package run will go through. Skips dependencies, builds and native dirs.
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", "android", "ios", ".expo", ".adlc", "e2e"])
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/
const fileCountCache = new Map()
function testFileCount(dir) {
  const hit = fileCountCache.get(dir)
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.n
  let n = 0
  const walk = (d, depth) => {
    if (depth > 12) return
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(d, e.name), depth + 1) }
      else if (TEST_FILE.test(e.name)) n++
    }
  }
  if (fs.existsSync(dir)) walk(dir, 0)
  fileCountCache.set(dir, { at: Date.now(), n })
  return n
}

// Subagents with a worktree of their own (implementers, debuggers) work in repo/.claude/worktrees/<agent>/,
// so their files are there rather than in the run's worktree.
function agentWorktrees(slug, n) {
  const dirs = [pdir(slug, "runs", String(n))]
  for (const root of [pdir(slug, "repo", ".claude", "worktrees"), pdir(slug, "runs", String(n), ".claude", "worktrees")]) {
    try { for (const w of fs.readdirSync(root)) dirs.push(path.join(root, w)) } catch { /* none */ }
  }
  return dirs
}
function runJobs(slug, n, since) {
  const starts = []
  for (const wt of agentWorktrees(slug, n)) {
    const dir = path.join(wt, ".adlc", "runs", String(n), "reports", "logs")
    try { for (const f of fs.readdirSync(dir)) if (f.endsWith(".log.start")) starts.push(path.join(dir, f)) } catch { /* none */ }
  }
  const from = since ? Date.parse(since) / 1000 - 60 : 0
  const num = (f) => { try { return Number(fs.readFileSync(f, "utf8").trim()) } catch { return null } }
  const history = suiteHistory(slug)
  return starts.map((f) => ({ log: f.slice(0, -".start".length), started: num(f) }))
    .filter((j) => j.started && j.started >= from).sort((a, b) => b.started - a.started).slice(0, 6)
    .map(({ log, started }) => {
      const code = num(`${log}.exit`)
      let ended = null
      try { if (code !== null) ended = fs.statSync(`${log}.exit`).mtime.toISOString() } catch { /* running */ }
      let cmd = ""
      try { cmd = stripAnsi(fs.readFileSync(`${log}.cmd`, "utf8")).trim().slice(0, 400) } catch { /* older adlc-bg */ }
      const p = logProgress(log) ?? { segments: [], markers: [], last: "" }
      const segments = p.segments.map((s) => {
        if (s.finished) return s
        const e = history.get(`${s.tool} ${s.label}`)
        if (e && e.total >= s.done) return { ...s, expected: e }
        // No history: count the package's test files (labels are worktree paths such as "apps/api").
        if ((s.tool === "vitest" || s.tool === "jest") && /^[\w.@-]+(\/[\w.@-]+)*$/.test(s.label) && s.label !== "tests") {
          const files = testFileCount(pdir(slug, "runs", String(n), s.label))
          if (files >= s.done && files > 0) return { ...s, expected: { total: files, durationS: null } }
        }
        return s
      })
      return { name: path.basename(log, ".log"), started: new Date(started * 1000).toISOString(), ended, exitCode: code,
        cmd, segments, markers: p.markers, last: p.last }
    })
}
// The run's tasks (tasks/T<k>.md from the design) and which the implementers finished, read from the
// whole lead log (implementer calls are few and spread over hours).
const taskCache = new Map()
function runTasks(slug, n, file) {
  let names = []
  try { names = fs.readdirSync(pdir(slug, "runs", String(n), ".adlc", "runs", String(n), "tasks")).filter((f) => /^T\d+\.md$/.test(f)) } catch { /* no design yet */ }
  if (!names.length) return null
  const f = pdir(slug, "logs", "runs", file)
  let m = 0
  try { m = fs.statSync(f).mtimeMs } catch { return null }
  const hit = taskCache.get(f)
  const p = hit && hit.m === m ? hit.p : taskProgress(tailLines(f, Infinity, 64 * 2 ** 20))
  taskCache.set(f, { m, p })
  return { total: names.length, done: p.done, running: p.running }
}
const stepCache = new Map()
function runStep(slug, file) {
  const f = pdir(slug, "logs", "runs", file)
  let m = 0
  try { m = fs.statSync(f).mtimeMs } catch { return null }
  const hit = stepCache.get(f)
  if (hit && hit.m === m) return hit.s
  const s = currentStep(tailLines(f, Infinity, 4 * 2 ** 20))
  stepCache.set(f, { m, s })
  return s
}

// The current command's own log, when it names one, with its progress so far (the command's output
// reaches the transcript only when it ends). Runner paths (/srv/adlc/projects/<slug>/…) map to DATA.
function stepWithLog(slug, n, step) {
  if (!step) return step
  const { cmd, ...doing } = step.doing ?? {}
  const out = { ...step, doing: step.doing ? doing : null }
  // Parallel subagents: their current tool call, without the raw command.
  if (step.parallel) out.parallel = step.parallel.map((a) => ({ ...a, doing: a.doing ? (({ cmd: _c, ...d }) => d)(a.doing) : null }))
  const rel = step.doing?.running ? commandLog(cmd) : null
  if (!rel) return out
  // A relative path is in the run's worktree or an agent's own; the newest such file. /tmp and other
  // paths inside the runner container can't be read from here.
  const file = rel.startsWith("/") ? (rel.includes("/projects/") ? path.join(DATA, rel.slice(rel.indexOf("/projects/") + 1)) : null)
    : agentWorktrees(slug, n).map((w) => path.join(w, rel)).filter((f) => fs.existsSync(f)).sort((a, b) => (mtime(b) ?? "").localeCompare(mtime(a) ?? ""))[0]
  if (!file || !file.startsWith(pdir(slug)) || !fs.existsSync(file)) return out
  // A job started with adlc-bg already has its own row under the step.
  if (fs.existsSync(`${file}.start`)) return out
  const p = logProgress(file)
  out.doing.log = { name: path.basename(file), segments: p?.segments ?? [], markers: p?.markers ?? [], last: p?.last ?? "", updated: mtime(file) }
  return out
}

function state(p, detail = false) {
  const st = (...f) => pdir(p.slug, "state", ...f)
  const snapshot = readJson(st("github.json"))
  const titles = new Map((snapshot?.queue ?? []).map((q) => [q.number, q.title]))
  let running = []
  try { running = fs.readdirSync(st("running")).filter((f) => f.endsWith(".pid")).map((f) => Number(f.slice(0, -4))) } catch { /* none */ }
  const all = runs(p.slug, 200)
  // The run's own progress record, in its worktree: runs/<n>/.adlc/runs/<n>/state.json
  const runState = (n) => {
    const j = readJson(pdir(p.slug, "runs", String(n), ".adlc", "runs", String(n), "state.json"))
    if (!j) return null
    // A rework records its number in `rework` and the step in `phase`; older runs wrote phase "rework-<k>".
    const phase = String(j.phase ?? "")
    const rework = Number.isInteger(j.rework) ? j.rework : Number(/^rework-(\d+)/.exec(phase)?.[1] ?? 0) || null
    // models: the run's model choices as the lead recorded them ({ design: "fable", … }); agents not named run on their defaults.
    const models = j.models && typeof j.models === "object" && !Array.isArray(j.models)
      ? Object.fromEntries(Object.entries(j.models).filter(([k, v]) => typeof k === "string" && typeof v === "string").slice(0, 20))
      : null
    return { phase, rework, risk: j.risk ?? null, scope: j.scope ?? null, tasks: Array.isArray(j.waves) ? j.waves.flat().length : null,
      models: models && Object.keys(models).length ? models : null }
  }
  // The models the poller resolved when it started the run (running/<n>.models.json): every step's model
  // and where it came from (the issue, the dashboard, adlc.yaml or ADLC's default).
  const runModels = (n) => {
    const j = readJson(st("running", `${n}.models.json`))
    if (!j || typeof j.steps !== "object" || !j.steps) return null
    const pick = (o, keys) => keys.flatMap((k) => {
      const v = o?.[k]
      return v && typeof v.model === "string" && typeof v.source === "string" ? [{ key: k, model: v.model, source: v.source }] : []
    })
    return { steps: pick(j.steps, MODEL_STEPS), agents: pick(j.agents ?? {}, Object.keys(j.agents ?? {}).slice(0, 20)),
      ignored: Array.isArray(j.ignored) ? j.ignored.filter((x) => typeof x === "string").slice(0, 20) : [],
      leadDefault: typeof j.lead_default === "string" ? j.lead_default : null }
  }
  const active = running.map((n) => {
    const run = all.find((r) => r.issue === n) ?? null
    const step = run ? runStep(p.slug, run.file) : null
    const progress = runState(n)
    if (progress) progress.phase = runPhase(progress.phase, step)
    return { issue: n, title: titles.get(n) ?? "", run, progress, models: runModels(n),
      ...(detail ? { step: stepWithLog(p.slug, n, step), jobs: runJobs(p.slug, n, run?.started),
        tasks: run ? runTasks(p.slug, n, run.file) : null } : {}) }
  })
  let backoffUntil = null
  try {
    const u = Number(fs.readFileSync(st("backoff_until"), "utf8"))
    if (u * 1000 > Date.now()) backoffUntil = new Date(u * 1000).toISOString()
  } catch { /* none */ }
  // Requests the runner hasn't applied yet: { action, at } from "<epoch-ms>-<action>.json".
  let pending = []
  try {
    pending = fs.readdirSync(path.join(DATA, "ui", "requests", p.slug))
      .map((f) => f.match(/^(\d+)-([a-z_]+(?::[a-z0-9-]+)?)\.json$/)).filter(Boolean)
      .map(([, ms, action]) => ({ action, at: new Date(Number(ms)).toISOString() }))
  } catch { /* none */ }
  let devDeployed = null
  try { devDeployed = fs.readFileSync(st("dev_deployed"), "utf8").trim() } catch { /* never */ }
  // The agents' Docker engine (images, build cache, volumes), written by the poller's housekeeping.
  // The merge train (approved agent PRs merged one after another), written by the poller.
  const mergeTrain = readJson(st("merge_train.json"))
  const settingsJson = readJson(st("settings.json"))
  const settings = settingsJson?.settings ?? null
  const leadModel = typeof settingsJson?.lead_model === "string" ? settingsJson.lead_model : null
  // The nightly workflow and its latest run (started from the dashboard with run_nightly), written by the poller.
  const nightly = readJson(st("nightly.json"))
  // Dev secrets the deployer found missing (the dev deploy waits for them), written by the deployer.
  const devMissingSecrets = readJson(st("dev_missing_secrets.json"))
  let dockerUsage = null
  try { dockerUsage = { text: fs.readFileSync(st("docker_usage"), "utf8").trim(), updated: fs.statSync(st("docker_usage")).mtime.toISOString() } } catch { /* not yet */ }
  const health = Object.fromEntries(COMPONENTS.map((c) => {
    const f = pdir(p.slug, "logs", `${c}.log`)
    const lines = tailLines(f, 200)
    return [c, { updated: mtime(f), last: stripAnsi(lines.at(-1) ?? "").slice(0, 300), lastSince: repeatedSince(lines) }]
  }))
  // The poller's heartbeat (state/heartbeat: "<epoch> <step>", rewritten at every step of its loop). It logs
  // only when something happens, so its log's age says nothing about whether it's alive; this does.
  // adlc-keepalive restarts it after ADLC_STALE_MIN minutes without one.
  try {
    const [epoch, step] = fs.readFileSync(st("heartbeat"), "utf8").trim().split(/\s+/)
    const at = Number(epoch)
    if (at > 0 && health.poller) health.poller.heartbeat = { at: new Date(at * 1000).toISOString(), step: /^[a-z_]{1,40}$/.test(step ?? "") ? step : "" }
  } catch { /* an older runner: no heartbeat */ }
  // The last snapshot refresh failed (state/snapshot_error, removed when one works): the snapshot shown is the
  // last good one.
  const snapErr = readJson(st("snapshot_error"))
  const snapshotError = snapErr && typeof snapErr.error === "string" ? { at: typeof snapErr.at === "string" ? snapErr.at : null, error: snapErr.error.slice(0, 300) } : null
  return {
    ...p,
    paused: fs.existsSync(st("paused")),
    loggedIn: fs.existsSync(st("logged_in")),
    backoffUntil, pending, devDeployed, devMissingSecrets, dockerUsage, mergeTrain, settings, leadModel, nightly, active, health,
    snapshot, snapshotError,
  }
}

// The dev server's disk (the data mounts live on it). Below the runner's minimum, no runs start.
const MIN_FREE_GB = Number(process.env.ADLC_MIN_FREE_GB ?? 15)
// Warn earlier than the hard minimum: growth shows up while there's still room to act.
const WARN_PCT = Number(process.env.ADLC_DISK_WARN_PCT ?? 75)
function disk() {
  try {
    const s = fs.statfsSync(DATA)
    return { freeGb: Math.floor((s.bavail * s.bsize) / 2 ** 30), totalGb: Math.floor((s.blocks * s.bsize) / 2 ** 30), minFreeGb: MIN_FREE_GB, warnPct: WARN_PCT }
  } catch { return null }
}
app.get("/api/disk", async () => disk())

// ── Hosts: this one is sampled here (/proc is the host's); CI-only hosts report in with their own
//    token (adlc ui host-token <name> here, adlc ui report <url> there).
const HOST_NAME = HOST_RE.test(process.env.ADLC_HOST_NAME ?? "") ? process.env.ADLC_HOST_NAME : "main"
const HOSTS_DIR = path.join(DATA, "ui", "hosts")
const STALE_MS = 3 * 60_000
const read = (f) => { try { return fs.readFileSync(f, "utf8") } catch { return "" } }
let lastStat = procStat(read("/proc/stat"))
let local = { cpuPct: null }
function sample() {
  const cur = procStat(read("/proc/stat"))
  local = { cpuPct: cpuPct(lastStat, cur), load1: Math.round(os.loadavg()[0] * 100) / 100, cores: os.cpus().length, mem: memInfo(read("/proc/meminfo")) }
  lastStat = cur
}
sample()
setInterval(sample, 15_000).unref()

function hosts() {
  const d = disk()
  const list = [{ name: HOST_NAME, role: "main", at: new Date().toISOString(), stale: false, ...local, disk: d && { freeGb: d.freeGb, totalGb: d.totalGb } }]
  let files = []
  try { files = fs.readdirSync(HOSTS_DIR).filter((f) => f.endsWith(".json")) } catch { /* no CI hosts */ }
  for (const f of files.sort()) {
    const r = readJson(path.join(HOSTS_DIR, f))
    const name = f.slice(0, -5)
    if (!r || !HOST_RE.test(name) || name === HOST_NAME) continue
    list.push({ ...r, name, role: "ci", stale: Date.now() - Date.parse(r.at) > STALE_MS })
  }
  return list
}
app.get("/api/hosts", async () => hosts())

// The ADLC commit this dashboard was started from (set by `adlc ui up`), shown in the sidebar.
app.get("/api/version", async () => ({ commit: /^[0-9a-f]{7,40}$/.test(process.env.ADLC_COMMIT ?? "") ? process.env.ADLC_COMMIT : null }))

app.post("/api/host-reports/:name", async (req, reply) => {
  const name = req.params.name
  if (rateLimited(`host:${req.ip}`)) return reply.code(429).send({ error: "too many attempts" })
  const want = HOST_RE.test(name) ? read(path.join(HOSTS_DIR, `${name}.token`)).trim() : ""
  const given = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")
  if (!want || !given || !safeEq(sessionValue(given), sessionValue(want))) return reply.code(401).send({ error: "unknown host or wrong token" })
  attempts.delete(`host:${req.ip}`)
  const r = hostReport(req.body)
  if (!r) return reply.code(400).send({ error: "not a host report" })
  const tmp = path.join(HOSTS_DIR, `.${name}.json.tmp`)
  fs.writeFileSync(tmp, JSON.stringify({ ...r, at: new Date().toISOString() }))
  fs.renameSync(tmp, path.join(HOSTS_DIR, `${name}.json`))
  return { ok: true, ci: ciSwitches() }
})
// The switches a CI-only host's registrars follow, per project ({ diet: { ci_one_pr: "on" } }). Its
// reporter writes them where the registrars read them; the main host's registrars read the poller's file.
const CI_SWITCHES = new Set(["ci_one_pr"])
const ciSwitches = () => Object.fromEntries(projects().map((p) => [p.slug, Object.fromEntries(
  (readJson(pdir(p.slug, "state", "settings.json"))?.settings ?? [])
    .filter((s) => CI_SWITCHES.has(s.key) && typeof s.value === "string").map((s) => [s.key, s.value]))]))

app.get("/api/projects", async () => projects().map((p) => {
  const s = state(p)
  return { slug: s.slug, repo: s.repo, paused: s.paused, backoffUntil: s.backoffUntil, pending: s.pending,
    active: s.active, counts: s.snapshot?.counts ?? null, snapshotAt: s.snapshot?.generatedAt ?? null,
    attention: s.snapshot?.attention?.length ?? 0,
    reviews: (s.snapshot?.pullRequests ?? []).filter((pr) => pr.labels.includes("adlc:needs-human-review")).length
      + (s.devMissingSecrets?.missing?.length ? 1 : 0),
    ciRunning: (s.snapshot?.actions?.runs ?? []).flatMap((r) => r.jobs ?? []).filter((j) => j.status === "in_progress").length }
}))

app.get("/api/projects/:slug", async (req, reply) => {
  const p = project(req.params.slug)
  return p ? state(p, true) : reply.code(404).send({ error: "unknown project" })
})

app.get("/api/projects/:slug/runs", async (req, reply) => {
  const p = project(req.params.slug)
  if (!p) return reply.code(404).send({ error: "unknown project" })
  return runs(p.slug, Math.min(Number(req.query.limit ?? 50) || 50, 500))
})

// Totals over every run: the logs on disk (the runs list is capped) plus the poller's ledger of runs whose
// log was deleted after the retention period.
app.get("/api/projects/:slug/runs/totals", async (req, reply) => {
  const p = project(req.params.slug)
  if (!p) return reply.code(404).send({ error: "unknown project" })
  const onDisk = runs(p.slug, Infinity)
  let ledger = ""
  try { ledger = fs.readFileSync(pdir(p.slug, "logs", "runs-ledger.jsonl"), "utf8") } catch { /* none yet */ }
  return runTotals([...onDisk, ...ledgerSummaries(ledger, new Set(onDisk.map((r) => r.file)))])
})

// Actions go to the project's control service (adlc-control, its own container), which applies them at once
// and answers with the result: { ok, action, messages, state }. A runner from before the control service
// has no socket: then the action becomes a request file its poller applies within a minute (202).
const controlSocket = (slug) => path.join(DATA, "run", slug, "control.sock")
app.post("/api/projects/:slug/actions", async (req, reply) => {
  const p = project(req.params.slug)
  if (!p) return reply.code(404).send({ error: "unknown project" })
  const action = String(req.body?.action ?? "")
  // Plus "run next" for one issue (the runner checks that it's open, agent work and not blocked).
  if (!ACTIONS.has(action) && !/^(prioritize|deprioritize|start):\d{1,7}$/.test(action)) return reply.code(400).send({ error: "unknown action" })
  const r = await controlRequest(controlSocket(p.slug), "POST", "/actions", { action })
  if (r.reached) {
    req.log.info({ project: p.slug, action, ok: r.body?.ok }, "dashboard action applied")
    return reply.code(r.status === 200 ? 200 : 502).send(r.body ?? { ok: false, messages: ["no answer from the control service"] })
  }
  if (r.error !== "absent") return reply.code(503).send({ ok: false, action, messages: [`the project's control service isn't answering (${r.error}): adlc up ${p.slug}`] })
  const dir = path.join(DATA, "ui", "requests", p.slug)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${Date.now()}-${action}.json`)
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ action, at: new Date().toISOString(), from: req.ip }))
  fs.renameSync(`${file}.tmp`, file)
  req.log.info({ project: p.slug, action }, "dashboard action requested")
  return reply.code(202).send({ ok: true, action, queued: true, messages: ["queued: this runner predates the control service, so it applies the change within a minute (adlc up to update)"] })
})

// ── Live streams (server-sent events) ────────────────────────────────────────
function sse(req, reply) {
  reply.hijack()
  const res = reply.raw
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" })
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  const timers = [setInterval(() => res.write(": ping\n\n"), 15_000)]
  req.raw.on("close", () => timers.forEach(clearInterval))
  return { send, timers }
}

// Follow a growing file from `pos`, line by line.
function follow(file, pos, onLines, timers) {
  let rest = ""
  timers.push(setInterval(() => {
    let size
    try { size = fs.statSync(file).size } catch { return }
    if (size < pos) pos = 0
    if (size === pos) return
    const fd = fs.openSync(file, "r")
    const buf = Buffer.alloc(size - pos)
    fs.readSync(fd, buf, 0, buf.length, pos)
    fs.closeSync(fd)
    pos = size
    const lines = (rest + buf.toString("utf8")).split("\n")
    rest = lines.pop() ?? ""
    if (lines.length) onLines(lines)
  }, 1000))
}

app.get("/api/projects/:slug/runs/:file/events", async (req, reply) => {
  const p = project(req.params.slug)
  if (!p || !RUN_FILE_RE.test(req.params.file)) return reply.code(404).send({ error: "unknown run" })
  const file = pdir(p.slug, "logs", "runs", req.params.file)
  if (!fs.existsSync(file)) return reply.code(404).send({ error: "unknown run" })
  const withSub = req.query.subagents === "1"
  const keep = (e) => withSub || !e.sub
  const { send, timers } = sse(req, reply)
  const backlog = []
  let pos = 0
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of rl) {
    pos += Buffer.byteLength(line) + 1
    for (const e of eventsFromLine(line)) if (keep(e)) { backlog.push(e); if (backlog.length > 3000) backlog.shift() }
  }
  pos = Math.min(pos, fs.statSync(file).size)
  send("backlog", backlog)
  follow(file, pos, (lines) => {
    const evs = lines.flatMap(eventsFromLine).filter(keep)
    if (evs.length) send("events", evs)
  }, timers)
})

app.get("/api/projects/:slug/logs/:component", async (req, reply) => {
  const p = project(req.params.slug)
  if (!p || !COMPONENTS.includes(req.params.component)) return reply.code(404).send({ error: "unknown log" })
  const file = pdir(p.slug, "logs", `${req.params.component}.log`)
  const { send, timers } = sse(req, reply)
  send("backlog", tailLines(file, 300).map(stripAnsi))
  let pos = 0
  try { pos = fs.statSync(file).size } catch { /* not yet */ }
  follow(file, pos, (lines) => send("lines", lines.map(stripAnsi)), timers)
})

// ── The web app ──────────────────────────────────────────────────────────────
if (fs.existsSync(PUBLIC)) {
  await app.register(fastifyStatic, { root: PUBLIC, wildcard: false, setHeaders: (res, p) => {
    res.setHeader("cache-control", p.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache")
  } })
  app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/")
    ? reply.code(404).send({ error: "not found" })
    : reply.header("cache-control", "no-cache").sendFile("index.html")))
}

app.get("/healthz", async () => "ok")

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8080) })
