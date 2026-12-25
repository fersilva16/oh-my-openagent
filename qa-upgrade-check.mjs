import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"

// PO decisions: omo#17778 (comment 8004933700) for v5.1.189, and 2026-12-25 for v5.1.192: the installed version runs the
// update, and up to 5.1.188 it can end with one EFAULT although the new version is in place. Nothing else is excused.
const KNOWN = /^omo update: install_failed: EFAULT: bad address in system call argument, rm '[^']*[\\/]omo\.exe\.old-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'$/
function isKnownMessage({ platform, old, want, rc, out }) {
  const [major, minor, patch] = /^(\d+)\.(\d+)\.(\d+)$/.exec(old)?.slice(1).map(Number) ?? []
  if (platform !== "win32" || !["5.1.189", "5.1.192"].includes(want) || rc !== 1) return false
  if (major !== 5 || minor !== 1 || !(patch <= 188)) return false
  const trouble = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /error|fail|TIMEOUT|\bE[A-Z]{3,}\b|exception|refus|denied|cannot|unable/i.test(l))
  return trouble.length === 1 && KNOWN.test(trouble[0])
}
const NEEDED = ["installed", "starts", "login", "login used", "settings", "session", "session file", "tool", "second update"]
const verdict = ({ failed, known, met }) =>
  failed || (known && NEEDED.some((n) => !met.has(n))) ? "FAIL" : known ? "PASSED WITH THE KNOWN MESSAGE" : "PASS"

if (process.argv[2] === "--self-test") {
  const line = "omo update: install_failed: EFAULT: bad address in system call argument, rm 'C:\\Users\\x\\bin\\omo.exe.old-6de42b45-3a2b-4199-aa25-008487be7926'"
  const ok = { platform: "win32", old: "5.1.188", want: "5.1.189", rc: 1, out: `Downloading omo 5.1.189\n${line}` }
  const all = new Set(NEEDED)
  const cases = [
    ["the known message", isKnownMessage(ok), true],
    ["from 5.1.164", isKnownMessage({ ...ok, old: "5.1.164" }), true],
    ["from 5.1.189 itself", isKnownMessage({ ...ok, old: "5.1.189", want: "5.1.190" }), false],
    ["to 5.1.190 from 5.1.188", isKnownMessage({ ...ok, want: "5.1.190" }), false],
    ["to 5.1.192 from 5.1.184", isKnownMessage({ ...ok, old: "5.1.184", want: "5.1.192" }), true],
    ["to 5.1.192 from 5.1.189", isKnownMessage({ ...ok, old: "5.1.189", want: "5.1.192" }), false],
    ["to 5.1.192 from 5.1.191", isKnownMessage({ ...ok, old: "5.1.191", want: "5.1.192" }), false],
    ["on macOS", isKnownMessage({ ...ok, platform: "darwin" }), false],
    ["on Linux", isKnownMessage({ ...ok, platform: "linux" }), false],
    ["another exit code", isKnownMessage({ ...ok, rc: 2 }), false],
    ["a time limit", isKnownMessage({ ...ok, rc: null, out: `${line}\n[TIMEOUT]` }), false],
    ["EPERM instead", isKnownMessage({ ...ok, out: line.replace("EFAULT: bad address in system call argument", "EPERM: operation not permitted") }), false],
    ["EFAULT on omo.exe", isKnownMessage({ ...ok, out: line.replace(/\.old-[0-9a-f-]+/, "") }), false],
    ["EFAULT on another call", isKnownMessage({ ...ok, out: line.replace(", rm ", ", rename ") }), false],
    ["a second error beside it", isKnownMessage({ ...ok, out: `error: checksum mismatch\n${line}` }), false],
    ["the message twice", isKnownMessage({ ...ok, out: `${line}\n${line}` }), false],
    ["no message at all", isKnownMessage({ ...ok, out: "" }), false],
    ["verdict: known, all met", verdict({ failed: 0, known: true, met: all }), "PASSED WITH THE KNOWN MESSAGE"],
    ["verdict: known, one failure", verdict({ failed: 1, known: true, met: all }), "FAIL"],
    ...NEEDED.map((n) => [`verdict: known, "${n}" missing`, verdict({ failed: 0, known: true, met: new Set(NEEDED.filter((x) => x !== n)) }), "FAIL"]),
    ["verdict: clean", verdict({ failed: 0, known: false, met: all }), "PASS"],
  ]
  const bad = cases.filter(([, got, want]) => got !== want)
  for (const [name, got] of bad) console.log(`SELF FAIL ${name}: ${got}`)
  console.log(`SELF ${cases.length - bad.length} of ${cases.length} right`)
  process.exit(bad.length ? 1 : 0)
}

const [scenario, OLD = "5.1.164", TARGET = "beta", WANT = "5.1.189"] = process.argv.slice(2)
const win = process.platform === "win32"
const H = mkdtempSync(join(process.env.UPGRADE_ROOT ?? tmpdir(), `omo-upgrade-${scenario}-`))
const proj = join(H, "proj")
const prefix = join(H, "p")
for (const d of [proj, prefix, join(H, "tmp"), join(H, "run"), join(H, "AppData", "Roaming"), join(H, "AppData", "Local")]) mkdirSync(d, { recursive: true })
const LOGIN = "login-key-kept-123"
const seen = []
let failed = 0
let toolNames = ""
let known = false
const met = new Set()
const say = (ok, what, condition) => {
  if (ok === false) failed += 1
  if (ok === true && condition) met.add(condition)
  console.log(`UPG ${process.platform} ${scenario} ${ok === undefined ? "INFO" : ok ? "PASS" : "FAIL"} ${what}`)
}

const server = createServer((req, res) => {
  let raw = ""
  req.on("data", (c) => (raw += c))
  req.on("end", () => {
    if (!req.url.endsWith("/chat/completions")) {
      res.setHeader("content-type", "application/json")
      return res.end(JSON.stringify({ object: "list", data: [{ id: "fake-1", object: "model" }] }))
    }
    const body = JSON.parse(raw)
    seen.push({ auth: req.headers.authorization, raw })
    const last = body.messages.at(-1)
    const tool = JSON.stringify(last?.content ?? "").includes("TOOL-QUESTION") && last.role === "user" ? ["bash", "powershell", "eval"].find((n) => body.tools?.some((x) => x.function?.name === n)) : undefined
    if (last?.role === "user" && JSON.stringify(last.content).includes("TOOL-QUESTION")) toolNames = (body.tools ?? []).map((x) => x.function?.name).join(",")
    if (tool && body.stream) {
      const cmd = "echo TOOL-RAN-OK"
      const args = tool === "eval" ? { language: "js", code: "print('TOOL-RAN-' + 'OK')", summary: "test" } : { command: cmd, description: "test" }
      const b = { id: `c${seen.length}`, object: "chat.completion.chunk", created: 1, model: body.model }
      res.setHeader("content-type", "text/event-stream")
      res.write(`data: ${JSON.stringify({ ...b, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`)
      return res.end("data: [DONE]\n\n")
    }
    const text = `answer-${seen.length}`
    const base = { id: `c${seen.length}`, object: "chat.completion.chunk", created: 1, model: body.model }
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
    if (!body.stream) {
      res.setHeader("content-type", "application/json")
      return res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }))
    }
    res.setHeader("content-type", "text/event-stream")
    for (const c of [
      { ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { ...base, choices: [], usage },
    ]) res.write(`data: ${JSON.stringify(c)}\n\n`)
    res.end("data: [DONE]\n\n")
  })
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const baseURL = `http://127.0.0.1:${server.address().port}/v1`

const keep = win ? ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"] : []
const path = [win ? join(H, "bin") : join(H, ".local", "bin"), win ? prefix : join(prefix, "bin"), dirname(process.execPath), process.env.UPGRADE_NPM_DIR, ...(win ? [process.env.PATH ?? process.env.Path] : ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].filter(Boolean).join(delimiter)
const env = {
  ...Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
  HOME: H, USERPROFILE: H, APPDATA: join(H, "AppData", "Roaming"), LOCALAPPDATA: join(H, "AppData", "Local"), PATH: path,
  TMPDIR: join(H, "tmp"), TEMP: join(H, "tmp"), TMP: join(H, "tmp"), XDG_RUNTIME_DIR: join(H, "run"), SHELL: "/bin/bash", LANG: "C.UTF-8",
  npm_config_prefix: prefix, npm_config_cache: join(H, "c"), npm_config_update_notifier: "false",
  ...(process.env.UPGRADE_GH_TOKEN ? { GH_TOKEN: process.env.UPGRADE_GH_TOKEN } : {}),
  OMO_INSTALL_QA: "1", OMO_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", OMO_INSTALL_ALLOW_SUDO: "1", OMO_INSTALL_DIR: win ? join(H, "bin") : join(H, ".local", "bin"),
}
const run = (cmd, args, seconds = 120) => new Promise((resolve) => {
  const child = spawn(cmd, args, { cwd: proj, env, stdio: ["ignore", "pipe", "pipe"], shell: win && !cmd.endsWith(".exe"), detached: !win })
  let out = ""
  child.stdout.on("data", (d) => (out += d))
  child.stderr.on("data", (d) => (out += d))
  const t = setTimeout(() => { out += "\n[TIMEOUT]"; try { win ? child.kill() : process.kill(-child.pid, "SIGKILL") } catch {} }, seconds * 1000)
  const done = (rc) => { clearTimeout(t); child.stdout.destroy(); child.stderr.destroy(); resolve({ rc, out: out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim() }) }
  child.on("error", (e) => { out += String(e); done(-1) })
  child.on("exit", (rc) => setTimeout(() => done(rc), 300))
})
const tail = (s, n = 220) => s.split("\n").filter(Boolean).slice(-3).join(" / ").slice(-n)
const version = async (cmd) => { const r = await run(cmd, ["--version"], 100); return r.out.split("\n").findLast((l) => /\d+\.\d+\.\d+/.test(l))?.trim() ?? `none (rc ${r.rc}) ${tail(r.out)}` }
const sum = (f) => (existsSync(f) ? createHash("sha256").update(readFileSync(f)).digest("hex").slice(0, 12) : "missing")
const files = (dir, ext) => { const out = []; const walk = (d) => { for (const e of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) { const p = join(d, e.name); e.isDirectory() ? walk(p) : (!ext || e.name.endsWith(ext)) && out.push(p) } }; walk(dir); return out }
const put = (f, v) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 }) }

const npmInstall = async (spec) => { const r = await run("npm", ["install", "-g", ...spec, "--no-audit", "--no-fund"], 280); say(r.rc === 0, `npm install -g ${spec.join(" ")}${r.rc === 0 ? "" : `: ${tail(r.out, 400)}`}`); return r.rc === 0 }
const installer = async (target) => {
  const r = win
    ? await run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& ([scriptblock]::Create((Invoke-RestMethod https://get.omo.dev/install.ps1))) ${target}`], 280)
    : await run("bash", ["-c", `curl -fsSL https://get.omo.dev/install.sh | bash -s -- ${target}`], 280)
  say(r.rc === 0, `installer ${target}${r.rc === 0 ? "" : `: ${tail(r.out, 400)}`}`)
  return r.rc === 0
}

const omo = win ? (scenario === "native" ? join(H, "bin", "omo.exe") : "omo") : "omo"
const agent = join(H, ".omo", "agent")
const native = async (update) => {
  say(true, `old version: ${await version(omo)}`)
  put(join(agent, "models.json"), { providers: { fake: { baseUrl: baseURL, api: "openai-completions", models: [{ id: "fake-1", name: "Fake" }] } } })
  put(join(agent, "auth.json"), { fake: { type: "api_key", key: LOGIN } })
  put(join(agent, "settings.json"), { defaultProvider: "fake", defaultModel: "fake-1", defaultThinkingLevel: "off", hideThinkingBlock: true })
  const first = await run(omo, ["-p", "ALPHA-QUESTION-1 say something"], 170)
  say(first.out.includes("answer-"), `old version answers one question: rc ${first.rc}, ${tail(first.out)}`)
  const hello = seen.findLast((s) => s.raw.includes("ALPHA-QUESTION-1"))
  say(hello?.auth === `Bearer ${LOGIN}`, "old version uses the stored login")
  for (const q of ["ALPHA-QUESTION-1B second turn", "ALPHA-QUESTION-1C third turn"]) {
    const r = await run(omo, ["-p", "--continue", q], 170)
    say(r.out.includes("answer-"), `old version, further turn: rc ${r.rc}, ${tail(r.out)}`)
  }
  const sessions = files(join(agent, "sessions"), ".jsonl").filter((f) => readFileSync(f, "utf8").includes("ALPHA-QUESTION-1"))
  say(sessions.length === 1, `old session on disk: ${sessions.length}`)
  const before = { auth: sum(join(agent, "auth.json")), models: sum(join(agent, "models.json")), settings: readFileSync(join(agent, "settings.json"), "utf8"), bytes: sessions[0] ? statSync(sessions[0]).size : 0 }
  const reached = await update()
  if (!reached) return
  const v = await version(omo)
  say(v.includes(WANT), `new version: ${v}`, "installed")
  say(sum(join(agent, "auth.json")) === before.auth, "login file unchanged, byte for byte", "login")
  say(sum(join(agent, "models.json")) === before.models, "model config unchanged, byte for byte")
  const count = seen.length
  const next = await run(omo, ["-p", "--continue", "BETA-QUESTION-2 go on"], 170)
  say(next.out.includes("answer-"), `new version starts and answers: rc ${next.rc}, ${tail(next.out)}`, "starts")
  const again = seen.slice(count).find((s) => s.raw.includes("BETA-QUESTION-2"))
  say(Boolean(["ALPHA-QUESTION-1 ", "ALPHA-QUESTION-1B", "ALPHA-QUESTION-1C", "answer-1"].every((x) => again?.raw.includes(x))), "old session continues: all three old turns are in the new request", "session")
  say(again?.auth === `Bearer ${LOGIN}`, "new version uses the same login", "login used")
  const t = await run(omo, ["-p", "--continue", "TOOL-QUESTION run it"], 170)
  const ran = seen.some((x) => { try { return JSON.parse(x.raw).messages.some((m) => m.role === "tool" && JSON.stringify(m.content).includes("TOOL-RAN-OK")) } catch { return false } })
  say(ran, `a tool runs in the continued session: rc ${t.rc}, ${tail(t.out)}; tools offered: ${toolNames.slice(0, 120)}`, "tool")
  if (TARGET === "self") {
    const u = await run(omo, ["update"], 280)
    const left = readdirSync(dirname(omo.includes(H) ? omo : join(H, ".local", "bin", "omo")))
    const clean = u.rc === 0 && !/error|fail|EFAULT|TIMEOUT/i.test(u.out) && !left.some((f) => f.includes(".old-"))
    say(clean && (await version(omo)).includes(WANT), `a second omo update: rc ${u.rc}, ${tail(u.out)}; files beside omo: ${left.join(", ")}`, "second update")
  }
  const s = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")), o = JSON.parse(before.settings)
  say(["defaultProvider", "defaultModel", "defaultThinkingLevel", "hideThinkingBlock"].every((k) => s[k] === o[k]), "the user's settings are kept", "settings")
  say(sessions.every((f) => existsSync(f) && statSync(f).size >= before.bytes), "old session file still there, not shortened", "session file")
}

try {
  if (scenario === "native") {
    if (await installer(OLD)) {
      // omo follows the channel in its receipt since #17678. A beta user's receipt says "beta"; an exact version makes it "pinned".
      const receipt = join(dirname(omo.includes(H) ? omo : join(H, ".local", "bin", "omo")), ".omo-install.json")
      if (process.env.OLD_CHANNEL) say(existsSync(receipt), "install receipt found")
      if (process.env.OLD_CHANNEL && existsSync(receipt)) {
        const record = JSON.parse(readFileSync(receipt, "utf8"))
        say(undefined, `installed as channel ${record.channel}, set to ${process.env.OLD_CHANNEL} as install.sh ${process.env.OLD_CHANNEL} writes it`)
        writeFileSync(receipt, JSON.stringify({ ...record, channel: process.env.OLD_CHANNEL }, null, 2) + "\n")
      }
    }
    if (!failed) await native(async () => {
      const d = await run(omo, ["update", "--dry-run"], 60)
      say(undefined, `omo update --dry-run takes: ${d.out.match(/releases\/download\/(v[^/]+)\/(\S+?)'/)?.slice(1).join(" ") ?? tail(d.out)}`)
      if (TARGET !== "self") return installer(TARGET)
      const u = await run(omo, ["update"], 280)
      known = isKnownMessage({ platform: process.platform, old: OLD, want: WANT, rc: u.rc, out: u.out })
      say(known ? undefined : u.rc === 0, `omo update: rc ${u.rc}, ${tail(u.out)}${known ? " (THE KNOWN MESSAGE, omo#17778)" : ""}`)
      say(undefined, `files beside omo after it: ${readdirSync(dirname(omo.includes(H) ? omo : join(H, ".local", "bin", "omo"))).join(", ")}`)
      return true
    })
  } else if (scenario === "omo-ai") {
    if (await npmInstall([`omo-ai@${OLD}`])) await native(async () => {
      const d = await run(omo, ["update", "--dry-run"], 60)
      say(undefined, `omo update --dry-run says: ${tail(d.out)}`)
      const u = await run(omo, ["update"], 280)
      const v = await version(omo)
      say(undefined, `omo update: rc ${u.rc}, ${tail(u.out)}; version after it: ${v}`)
      const again = await run(omo, ["-p", "--continue", "GAMMA-QUESTION still there"], 170)
      say(again.out.includes("answer-") && Boolean(seen.findLast((s) => s.raw.includes("GAMMA-QUESTION"))?.raw.includes("ALPHA-QUESTION-1")), `after omo update it starts and the old session continues: ${tail(again.out)}`)
      return v.includes(WANT)
    })
  } else {
    const oc = "opencode"
    if (await npmInstall(["opencode-ai@latest", `${scenario}@${OLD}`])) {
      say(true, `old version: ${await version("oh-my-opencode")}, opencode ${await version(oc)}`)
      const conf = join(H, ".config", "opencode")
      put(join(conf, "opencode.json"), { $schema: "https://opencode.ai/config.json", model: "fake/fake-1", small_model: "fake/fake-1", autoupdate: false, provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL }, models: { "fake-1": { name: "Fake", limit: { context: 200000, output: 8000 } } } } } })
      const login = join(H, ".local", "share", "opencode", "auth.json")
      put(login, { fake: { type: "api", key: LOGIN } })
      const inst = await run("oh-my-opencode", ["install", "--no-tui", "--claude=no", "--openai=no", "--gemini=no", "--copilot=no", "--skip-auth"], 170)
      say(inst.rc === 0, `oh-my-opencode install: rc ${inst.rc}, ${tail(inst.out, 160)}`)
      const cfgs = files(conf).filter((f) => /\.jsonc?$/.test(f) && !f.includes("node_modules"))
      const plugin = () => cfgs.map((f) => readFileSync(f, "utf8").match(/"plugin"\s*:\s*\[[^\]]*\]/)?.[0]?.replace(/\s+/g, " ")).filter(Boolean).join(" ")
      say(undefined, `config files: ${cfgs.map((f) => f.slice(conf.length + 1)).join(", ")}; ${plugin()}`)
      const own = cfgs.filter((f) => /oh-my|omo/.test(f))
      for (const f of own) { const t = readFileSync(f, "utf8"); if (t.includes("{")) writeFileSync(f, t.replace("{", '{\n  "disabled_hooks": ["startup-toast"],')) }
      const t0 = Date.now()
      const first = await run(oc, ["run", "-m", "fake/fake-1", "ALPHA-QUESTION-1 say something"], 780)
      say(undefined, `first start took ${Math.round((Date.now() - t0) / 1000)} s (OpenCode installs the plugin itself)`)
      const more = await run(oc, ["run", "--continue", "-m", "fake/fake-1", "ALPHA-QUESTION-1B second turn"], 300)
      say(more.out.includes("answer-"), `old version, second turn: rc ${more.rc}, ${tail(more.out)}`)
      say(first.out.includes("answer-"), `old version answers one question: rc ${first.rc}, ${tail(first.out)}`)
      say(seen.findLast((s) => s.raw.includes("ALPHA-QUESTION-1"))?.auth === `Bearer ${LOGIN}`, "old version uses the stored login")
      const loaded = () => files(join(H, ".cache", "opencode"), "package.json").filter((f) => /node_modules[\\/](oh-my-opencode|oh-my-openagent)[\\/]package\.json$/.test(f)).map((f) => { const j = JSON.parse(readFileSync(f, "utf8")); return `${j.name}@${j.version}` }).join(", ")
      say(undefined, `plugin loaded by opencode: ${loaded() || "none in its cache"}`)
      const before = { login: sum(login), cfg: Object.fromEntries(cfgs.map((f) => [f, sum(f)])) }
      if (await npmInstall([`${scenario}@${TARGET}`])) {
        const v = await version("oh-my-opencode")
        say(v.includes(WANT), `new version: ${v}`)
        for (const f of cfgs) { const t = readFileSync(f, "utf8"); const n = t.replace(/"(oh-my-opencode|oh-my-openagent)(@[^"]*)?"/g, `"$1@${TARGET}"`); if (n !== t && /"plugin"/.test(t)) { writeFileSync(f, n); before.cfg[f] = sum(f) } }
        say(undefined, `plugin entry for the test set to the target: ${plugin()}`)
        const count = seen.length
        const t1 = Date.now()
        const next = await run(oc, ["run", "--continue", "-m", "fake/fake-1", "BETA-QUESTION-2 go on"], 780)
        say(undefined, `first start after the update took ${Math.round((Date.now() - t1) / 1000)} s`)
        say(next.out.includes("answer-"), `new version starts and answers: rc ${next.rc}, ${tail(next.out)}`)
        say(loaded().includes(`@${WANT}`), `plugin loaded by opencode: ${loaded() || "none in its cache"}`)
        const again = seen.slice(count).find((s) => s.raw.includes("BETA-QUESTION-2"))
        say(Boolean(again?.raw.includes("ALPHA-QUESTION-1 ") && again.raw.includes("ALPHA-QUESTION-1B")), "old session continues: both old turns are in the new request")
        const tq = await run(oc, ["run", "--continue", "-m", "fake/fake-1", "TOOL-QUESTION run it"], 300)
        say(seen.some((x) => { try { return JSON.parse(x.raw).messages.some((m) => m.role === "tool" && JSON.stringify(m.content).includes("TOOL-RAN-OK")) } catch { return false } }), `a tool runs in the continued session: rc ${tq.rc}, ${tail(tq.out)}`)
        say(again?.auth === `Bearer ${LOGIN}`, "new version uses the same login")
        say(sum(login) === before.login, "login file unchanged, byte for byte")
        for (const f of cfgs) say(sum(f) === before.cfg[f], `config kept: ${f.slice(conf.length + 1)}`)
        const doc = await run("oh-my-opencode", ["doctor", "--status"], 100)
        say(undefined, `doctor: rc ${doc.rc}, ${tail(doc.out, 300)}`)
      }
    }
  }
} catch (e) {
  say(false, `test error ${String(e?.stack ?? e).slice(0, 400)}`)
} finally {
  server.closeAllConnections?.()
  server.close()
  if (!win) await new Promise((r) => { const k = spawn("pkill", ["-KILL", "-f", H], { stdio: "ignore" }); k.on("exit", r); k.on("error", r) })
  try { rmSync(H, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) } catch (e) { console.log(`UPG cleanup left ${H}: ${e.code}`) }
}
const result = verdict({ failed, known, met })
if (known) console.log(`UPG ${process.platform} ${scenario} conditions met: ${NEEDED.filter((n) => met.has(n)).join(", ")}; missing: ${NEEDED.filter((n) => !met.has(n)).join(", ") || "none"}`)
console.log(`UPG ${process.platform} ${scenario} ${OLD} RESULT ${result}${failed ? ` (${failed})` : ""}`)
process.exit(result === "FAIL" ? 1 : 0)
