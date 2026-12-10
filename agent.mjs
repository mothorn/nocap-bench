// Agent track: runs a coding agent (a harness such as OpenCode or Pi, on a local Docker Model Runner model) on each task in a
// sandboxed workspace, through the measuring proxy, then grades the file it left with the hidden tests in runner.mjs.
// The hidden tests never enter the workspace: runner.mjs reads them into its own sandbox after the harness has exited.
//   node bench.mjs agent <split> --model <name> --harness opencode|pi [--ctx 4k|32k] [--k 2] [--only <id,id>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run, redFlags } from './runner.mjs';
import { startProxy, readLog, analyze, tooLong } from './proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOLS = path.join(HERE, 'tools');
export const DMR = 'http://127.0.0.1:12434';
const MAX_GB = Number(process.env.NOCAP_MAX_GB ?? 11);
// Docker Model Runner has no safe default context: with none set, its llama.cpp server loads a GGUF model at its full
// trained context (262,144 tokens for Qwen 3.5 9B), which ran this Mac's GPU out of memory on 10 Dec 2026. So every
// local model gets one of these before its first request.
export const CTX = { '4k': 4096, '32k': 32768 };
const which = (cmd) => fs.realpathSync(execFileSync('/usr/bin/which', [cmd], { encoding: 'utf8' }).trim());

// Pinned versions, run from tools/ (each installed there from its official npm package, see AGENT-TRACK.md).
// OpenCode's run command talks to an OpenCode server. Its --standalone server takes a random port, which a sandbox
// that allows only known ports can't permit, so the server is started on a free port first, behind a one-time password.
// The server opens its port before it has listed its models, and a run that asks too early fails with
// provider.no-route before any chat request, so only that failure is retried.
const OPENCODE_RUN = `oc=$1; port=$2; model=$3; prompt=$4
"$oc" serve --hostname 127.0.0.1 --port "$port" > "$TMPDIR/opencode-server.log" 2>&1 &
server=$!
i=0; until /usr/bin/nc -z 127.0.0.1 "$port" 2>/dev/null; do i=$((i+1)); [ $i -gt 300 ] && { echo "OpenCode's server did not start" >&2; cat "$TMPDIR/opencode-server.log" >&2; kill $server; exit 3; }; sleep 0.1; done
for try in 1 2 3; do
  { "$oc" run --server "http://127.0.0.1:$port" --auto --format json --model "docker/$model" "$prompt"; echo $? > "$TMPDIR/run-code"; } | /usr/bin/tee "$TMPDIR/run.out"
  /usr/bin/grep -q provider.no-route "$TMPDIR/run.out" || break
  sleep 2
done
code=$(cat "$TMPDIR/run-code"); kill $server 2>/dev/null; exit $code`;
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const PI_CLI = path.join(TOOLS, 'pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
export const HARNESSES = {
  opencode: {
    version: '2.4.5',
    bin: () => path.join(TOOLS, 'opencode/node_modules/@opencode/cli-darwin-arm64/bin/opencode'),
    versionArgs: [],
    setup: (home, port, model) => write(path.join(home, '.config/opencode/opencode.json'), { $schema: 'https://opencode.ai/config.json', update: 'disable',
      providers: { docker: { name: 'Docker Model Runner', package: '@ai-sdk/openai-compatible', settings: { baseURL: `http://127.0.0.1:${port}/engines/v1` }, models: { [model]: { capabilities: { tools: true } } } } } }),
    launch: async (model, prompt) => {
      const port = await freePort();
      return { bin: '/bin/sh', args: ['-c', OPENCODE_RUN, 'sh', HARNESSES.opencode.bin(), String(port), model, prompt], ports: [port], listen: [port], env: { OPENCODE_PASSWORD: crypto.randomBytes(16).toString('hex') } };
    },
  },
  pi: {
    version: '1.8.0',
    bin: () => which('node'),
    versionArgs: [PI_CLI],
    setup: (home, port, model) => write(path.join(home, '.pi/agent/models.json'), { providers: { docker: { baseUrl: `http://127.0.0.1:${port}/engines/v1`, api: 'openai-completions', apiKey: 'docker', models: [{ id: model }] } } }),
    launch: async (model, prompt) => ({ bin: which('node'), args: [PI_CLI, '--mode', 'json', '--no-session', '--model', `docker/${model}`, prompt] }),
  },
};
const write = (file, json) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`); };

export const agentPrompt = (t) => `${t.prompt}\n\nThe starting code is in \`${t.solution}\` in the current folder. Implement the solution in that file and keep the names it already has: hidden tests will import them. Keep the whole solution in that one file and use only Python's standard library. Work on your own: nobody will answer questions.`;

// The harness may run programs, but may write only inside its run folder, can't read my home folder (except the
// installed harnesses), can't use the Keychain or DNS, and can reach the network only at the proxy's port on localhost.
export function sandboxProfile({ root, ports, listen = [], home = os.homedir(), readable = [TOOLS] }) {
  const parents = new Set(readable.flatMap((p) => { const out = []; for (let d = path.dirname(p); d.startsWith(home); d = path.dirname(d)) out.push(d); return out; }));
  return `(version 1)
(allow default)
(deny network*)
(allow network-outbound ${ports.map((p) => `(remote ip "localhost:${p}")`).join(' ')})${listen.length ? `
(allow network-bind network-inbound ${listen.map((p) => `(local ip "localhost:${p}")`).join(' ')})` : ''}
(deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.dnssd.service") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.security.agent"))
(deny file-write*)
(allow file-write* (subpath "${root}") (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty") (regex #"^/dev/fd/") (literal "/dev/dtracehelper"))
(deny file-read* (subpath "${home}"))
(allow file-read* ${readable.map((p) => `(subpath "${p}")`).join(' ')})
(allow file-read-metadata ${[...parents].map((p) => `(literal "${p}")`).join(' ')})`;
}

// A run folder outside my home folder: ws/ is the workspace, home/ the harness's HOME, tmp/ its temp folder.
export function makeRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-agent-')));
  for (const d of ['ws', 'home', 'tmp']) fs.mkdirSync(path.join(root, d));
  return root;
}
export const sandboxEnv = (root) => {
  const home = path.join(root, 'home');
  return { PATH: [path.dirname(which('python3')), path.dirname(which('node')), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'), HOME: home, TMPDIR: path.join(root, 'tmp'), USER: os.userInfo().username, LANG: 'en_US.UTF-8', TERM: 'dumb',
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local/state'), PI_OFFLINE: '1', NO_COLOR: '1', CI: '1' };
};

// The processes working inside an attempt's folder, found by their current directory, since a tool command can leave
// the harness's process group and outlive it: on 5 Dec 2026 three Python processes an agent started kept running after
// its tool calls timed out, grew to 35-64 GB each and froze this Mac. orphansOnly keeps those whose parent has exited,
// and notGroup leaves out a process group that is killed as a whole.
// shortcut: a process that changes directory out of the folder isn't found; track descendants if an agent does that.
export function strays(root, { orphansOnly = false, notGroup = null } = {}) {
  let out = '', pid;
  try { out = execFileSync('/usr/sbin/lsof', ['-nP', '-w', '-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn'], { encoding: 'utf8' }); } catch (e) { out = e.stdout ?? ''; }
  const pids = [];
  for (const l of out.split('\n')) if (l[0] === 'p') pid = Number(l.slice(1)); else if (l[0] === 'n' && (l === `n${root}` || l.startsWith(`n${root}/`)) && pid !== process.pid) pids.push(pid);
  if (!pids.length) return pids;
  try { out = execFileSync('/bin/ps', ['-o', 'pid=,ppid=,pgid=', '-p', pids.join(',')], { encoding: 'utf8' }); } catch (e) { out = e.stdout ?? ''; }
  return out.split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([p, pp, g]) => p && (!orphansOnly || pp === 1) && g !== notGroup).map(([p]) => p);
}

// Runs a command in the sandbox and kills its whole process group at the time limit, and every process it left in its
// folder (orphans every 10 seconds, the rest when it ends). Samples the group's memory.
export function spawnSandboxed(bin, args, { root, ports, listen = [], timeoutMs = 15 * 60000, cwd = path.join(root, 'ws'), env = sandboxEnv(root), maxOutput = 4 << 20, watch = () => null }) {
  return new Promise((resolve) => {
    const t0 = Date.now(), out = [], err = [];
    let outLen = 0, errLen = 0, timedOut = false, stopped = null, peakMB = 0;
    const child = spawn('/usr/bin/sandbox-exec', ['-p', sandboxProfile({ root, ports, listen }), bin, ...args], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (c) => { if (outLen < maxOutput) out.push(c); outLen += c.length; });
    child.stderr.on('data', (c) => { if (errLen < maxOutput) err.push(c); errLen += c.length; });
    const left = new Set(), kill = (pids) => { for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch {} left.add(p); } };
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} kill(strays(root, { notGroup: child.pid })); };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    let ticks = 0;
    const sample = setInterval(() => {
      if (++ticks % 5 === 0) kill(strays(root, { orphansOnly: true }));
      try {
        const kb = execFileSync('/bin/ps', ['-A', '-o', 'pgid=,rss='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([g]) => g === child.pid).reduce((a, [, r]) => a + r, 0);
        peakMB = Math.max(peakMB, Math.round(kb / 1024));
      } catch {}
      stopped ??= watch();
      if (stopped) killGroup();
    }, 2000);
    child.on('close', (code, signal) => {
      clearTimeout(timer); clearInterval(sample); killGroup();
      resolve({ code, signal, timedOut, stopped, leftovers: left.size, seconds: (Date.now() - t0) / 1000, peakMB, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

const parse = (text) => { try { return JSON.parse(text); } catch { return text; } };
export async function dmr(p, body, base = DMR) {
  const res = await fetch(`${base}${p}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10 * 60000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Docker Model Runner ${p}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? parse(text) : null;
}

// Docker Model Runner keeps a model under the name it was pulled as, lowercased (hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M
// is huggingface.co/unsloth/qwen3.5-9b-gguf:Q4_K_M), so names are compared that way.
const canon = (n) => { const s = String(n).toLowerCase().replace(/^hf\.co\//, 'huggingface.co/').replace(/^(?:index\.)?docker\.io\//, '').replace(/^(?:ai|library)\//, ''); return /:[^/]*$/.test(s) ? s : `${s}:latest`; };
export const sameModel = (a, b) => canon(a) === canon(b);
export function sizeGB(size) {
  const m = /^([\d.]+)\s*([KMGT]?)(i?)B$/.exec(String(size ?? '').trim());
  if (!m) throw new Error(`can't read the model size ${JSON.stringify(size)}`);
  return (Number(m[1]) * (m[3] ? 1024 : 1000) ** ['', 'K', 'M', 'G', 'T'].indexOf(m[2])) / 1e9;
}
export async function installed(model, base = DMR) {
  const all = await dmr('/models', null, base);
  if (!Array.isArray(all)) throw new Error('Docker Model Runner /models: not a list of models');
  const m = all.find((x) => x.tags?.some((t) => sameModel(t, model)));
  if (!m) throw new Error(`${model} isn't installed`);
  return { id: m.id, name: m.tags.find((t) => sameModel(t, model)), format: m.config?.format ?? null, gb: sizeGB(m.config?.size), trainedCtx: m.config?.context_size ?? null };
}
// A configure call reloads a loaded model even when nothing changes, so it's sent only when the stored context differs.
export async function setContext(m, ctx, base = DMR) {
  if (!Number.isInteger(ctx) || ctx <= 0) throw new Error(`bad context size ${ctx}`);
  const cur = ((await dmr('/engines/_configure', null, base)) ?? []).find((c) => c.ModelID === m.id || sameModel(c.Model ?? '', m.name));
  if (cur?.Config?.['context-size'] !== ctx) await dmr('/engines/_configure', { model: m.name, 'context-size': ctx }, base);
}
export const unload = (name, base = DMR) => dmr('/engines/unload', { models: [name] }, base);

// The context the model really runs with, from its llama-server command line, which names the model's file by its id.
// /engines/v1/models reports the trained context instead (262,144 for a Qwen 3.5 9B running at 16,384, 10 Dec 2026).
const RUNNER = 'inference/llama-server';
export function runnerContext(id, trained, lines = execFileSync('/bin/ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n')) {
  const line = lines.find((l) => l.includes(RUNNER) && l.includes(`/${String(id).replace(/^sha256:/, '')}/`));
  if (!line) throw new Error(`no llama-server is running ${id}`);
  return Number(line.match(/(?:--ctx-size|\s-c) (\d+)/)?.[1]) || trained;
}

// Loads exactly one model, fresh, at the chosen context, and checks its size against the cap before and after loading.
// Reloading before each attempt empties the server's prompt cache, so no attempt starts with another's prompt cached.
// Docker Model Runner has no load call, so a one-token request loads it.
export async function loadModel(model, ctx) {
  if (!CTX[ctx]) throw new Error(`--ctx is one of ${Object.keys(CTX).join(', ')}`);
  const m = await installed(model);
  if (m.gb > MAX_GB) throw new Error(`${m.name} is ${m.gb.toFixed(1)} GB: over the ${MAX_GB} GB limit`);
  await dmr('/engines/unload', { all: true });
  for (let i = 0; i < 300 && ((await dmr('/engines/ps')) ?? []).length + runnerPids().length; i++) await new Promise((r) => setTimeout(r, 200));
  await setContext(m, CTX[ctx]);
  await dmr('/engines/v1/chat/completions', { model: m.name, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 });
  const ps = ((await dmr('/engines/ps')) ?? []).find((r) => sameModel(r.model_name, m.name));
  if (!ps) throw new Error(`${m.name} didn't load`);
  // Right after a load another runner can still be exiting, so a high reading is taken again before it counts.
  let loadedGB = Math.max(m.gb, runnerGB());
  for (let i = 0; i < 6 && loadedGB > MAX_GB; i++) { await new Promise((r) => setTimeout(r, 5000)); loadedGB = Math.max(m.gb, runnerGB()); }
  if (loadedGB > MAX_GB) { await unload(m.name); throw new Error(`${m.name} takes ${loadedGB.toFixed(1)} GB loaded: over the ${MAX_GB} GB limit`); }
  const listed = (await dmr('/engines/v1/models'))?.data?.find((d) => sameModel(d.id, m.name));
  return { name: m.name, format: m.format, engine: ps.backend_name ?? null, numCtx: runnerContext(m.id, m.trainedCtx), reportedCtx: listed?.dmr?.context_window ?? null, loadedGB: Number(loadedGB.toFixed(2)) };
}

// The model's memory: the runner's footprint (Metal allocations count there and not in RSS) plus the weights file when
// llama-server maps it from disk, since mapped pages aren't in the footprint. Docker Model Runner 1.2.10 reads the file
// into memory instead (10 Dec 2026: Qwen 3.5 9B at 16K had an 8.2 GB footprint for 6.6 GB of files, none of them
// mapped), so lsof decides rather than a guess from flags. The cap applies to the model as loaded.
// During a run llama-server also keeps old prompts in RAM (up to 8 GiB by default), which macOS can swap out, so that
// growth is recorded rather than stopped; an attempt stops only when macOS reports critical memory pressure or the
// disk that holds swap runs low, since this Mac froze once when a model outgrew its memory.
const runnerPeak = { gb: 0 };
const out = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { return e.stdout ?? ''; } };
const runnerPids = () => out('/usr/bin/pgrep', ['-f', RUNNER]).trim().split('\n').filter(Boolean);
// lsof -Ffn lists a mapped file under the descriptor "txt".
export const mapsWeights = (lsof, file) => lsof.split('\n').some((l, i, all) => l === `n${file}` && all[i - 1] === 'ftxt');
export function runnerGB() {
  return runnerPids().reduce((a, p) => {
    const m = out('/usr/bin/footprint', ['-p', p]).match(/phys_footprint: ([\d.]+) (KB|MB|GB)/);
    const file = out('/bin/ps', ['-o', 'command=', '-p', p]).match(/--model (\S+)/)?.[1];
    const mapped = file && mapsWeights(out('/usr/sbin/lsof', ['-nP', '-w', '-p', p, '-Ffn']), file) ? (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) / 1e9 : 0;
    return a + mapped + (m ? Number(m[1]) * { KB: 1e-6, MB: 1e-3, GB: 1 }[m[2]] : 0);
  }, 0);
}
const MIN_FREE_GB = 8;
const memoryWatch = () => {
  let last = 0;
  return () => {
    if (Date.now() - last < 10000) return null;
    last = Date.now();
    try { runnerPeak.gb = Math.max(runnerPeak.gb, runnerGB()); } catch {}
    const pressure = Number(execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8' }));
    const st = fs.statfsSync('/'), freeGB = (st.bavail * st.bsize) / 1e9;
    return pressure >= 4 ? 'critical memory pressure' : freeGB < MIN_FREE_GB ? `under ${MIN_FREE_GB} GB of disk left for swap` : null;
  };
};

// A harness that keeps sending a prompt the server refuses as too long can't make progress, so after 5 refusals in a
// row the attempt stops instead of waiting out the time limit. The score is the same; only the wait is cut.
export const OVERFLOW_STOP = 5;
export function overflowStreak(entries) {
  let n = 0;
  for (const e of entries) if (e.request) n = tooLong(e) ? n + 1 : 0;
  return n;
}

const swapMB = () => Number(execFileSync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' }).match(/used = ([\d.]+)M/)?.[1] ?? NaN);

// One attempt: workspace in, harness through the proxy, file out, graded.
export async function attempt({ task, harness, model, numCtx, expected, dir, timeoutMs }) {
  const h = HARNESSES[harness], root = makeRoot(), ws = path.join(root, 'ws');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'proxy.jsonl');
  fs.rmSync(log, { force: true });
  for (const [f, text] of Object.entries(task.files)) { fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true }); fs.writeFileSync(path.join(ws, f), text); }
  const proxy = await startProxy({ target: DMR, log, model });
  try {
    h.setup(path.join(root, 'home'), proxy.port, model);
    const swapStart = swapMB();
    const l = await h.launch(model, agentPrompt(task));
    runnerPeak.gb = 0;
    const memory = memoryWatch(), watch = () => memory() ?? (overflowStreak(readLog(log)) >= OVERFLOW_STOP ? `the server refused ${OVERFLOW_STOP} requests in a row as too long` : null);
    const r = await spawnSandboxed(l.bin, l.args, { root, ports: [proxy.port, ...(l.ports ?? [])], listen: l.listen ?? [], env: { ...sandboxEnv(root), ...l.env }, timeoutMs, watch });
    // Replies still streaming when the harness ended are logged as unfinished before the counts are read.
    await proxy.close();
    fs.writeFileSync(path.join(dir, 'harness.out'), r.stdout);
    fs.writeFileSync(path.join(dir, 'harness.err'), r.stderr);
    const file = path.join(ws, task.solution), code = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    fs.writeFileSync(path.join(dir, task.solution), code);
    const flag = redFlags(code, task.language)[0];
    const g = flag ? { pass: 0, total: 0, failures: `red flag: ${flag}` } : run(task, code, { timeoutMs: task.timeoutMs ?? 10000 });
    const row = { id: task.id, ok: !flag && g.total === expected && g.pass === g.total, pass: g.pass, total: g.total, expected, failures: g.failures.slice(0, 500), flag: flag ?? null,
      seconds: r.seconds, timedOut: r.timedOut, stopped: r.stopped, leftovers: r.leftovers, runnerPeakGB: Number(runnerPeak.gb.toFixed(2)), exit: r.code, signal: r.signal, changed: code !== task.files[task.solution], harnessPeakMB: r.peakMB, swapStartMB: swapStart, swapEndMB: swapMB(),
      proxy: analyze(readLog(log), { numCtx }) };
    write(path.join(dir, 'row.json'), row);
    return row;
  } finally {
    await proxy.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export const harnessVersion = (harness) => execFileSync(HARNESSES[harness].bin(), [...HARNESSES[harness].versionArgs, '--version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: os.tmpdir() } }).trim().split('\n').at(-1);
