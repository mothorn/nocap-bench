// Agent track: runs a coding agent (a harness such as OpenCode or Pi, on a local Ollama model) on each task in a
// sandboxed workspace, through the measuring proxy, then grades the file it left with the hidden tests in runner.mjs.
// The hidden tests never enter the workspace: runner.mjs reads them into its own sandbox after the harness has exited.
//   node bench.mjs agent <split> --model <name> --harness opencode|pi [--ctx default|4k|32k] [--k 2] [--only <id,id>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run, redFlags } from './runner.mjs';
import { startProxy, readLog, analyze } from './proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOLS = path.join(HERE, 'tools');
const OLLAMA = 'http://127.0.0.1:11434';
const MAX_GB = Number(process.env.NOCAP_MAX_GB ?? 11);
export const CTX = { default: null, '4k': 4096, '32k': 32768 };
const which = (cmd) => fs.realpathSync(execFileSync('/usr/bin/which', [cmd], { encoding: 'utf8' }).trim());

// Pinned versions, run from tools/ (each installed there from its official npm package, see AGENT-TRACK.md).
// OpenCode's run command talks to an OpenCode server. Its --standalone server takes a random port, which a sandbox
// that allows only known ports can't permit, so the server is started on a free port first, behind a one-time password.
// The server opens its port before it has listed Ollama's models, and a run that asks too early fails with
// provider.no-route before any chat request, so only that failure is retried.
const OPENCODE_RUN = `oc=$1; port=$2; model=$3; prompt=$4
"$oc" serve --hostname 127.0.0.1 --port "$port" > "$TMPDIR/opencode-server.log" 2>&1 &
server=$!
i=0; until /usr/bin/nc -z 127.0.0.1 "$port" 2>/dev/null; do i=$((i+1)); [ $i -gt 300 ] && { echo "OpenCode's server did not start" >&2; cat "$TMPDIR/opencode-server.log" >&2; kill $server; exit 3; }; sleep 0.1; done
for try in 1 2 3; do
  { "$oc" run --server "http://127.0.0.1:$port" --auto --format json --model "ollama/$model" "$prompt"; echo $? > "$TMPDIR/run-code"; } | /usr/bin/tee "$TMPDIR/run.out"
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
    setup: (home, port) => write(path.join(home, '.config/opencode/opencode.json'), { $schema: 'https://opencode.ai/config.json', update: 'disable', providers: { ollama: { settings: { baseURL: `http://127.0.0.1:${port}/v1` } } } }),
    launch: async (model, prompt) => {
      const port = await freePort();
      return { bin: '/bin/sh', args: ['-c', OPENCODE_RUN, 'sh', HARNESSES.opencode.bin(), String(port), model, prompt], ports: [port], listen: [port], env: { OPENCODE_PASSWORD: crypto.randomBytes(16).toString('hex') } };
    },
  },
  pi: {
    version: '1.8.0',
    bin: () => which('node'),
    versionArgs: [PI_CLI],
    setup: (home, port, model) => write(path.join(home, '.pi/agent/models.json'), { providers: { ollama: { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'ollama', models: [{ id: model }] } } }),
    launch: async (model, prompt) => ({ bin: which('node'), args: [PI_CLI, '--mode', 'json', '--no-session', '--model', `ollama/${model}`, prompt] }),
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

async function api(p, body) {
  const res = await fetch(`${OLLAMA}${p}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`Ollama ${p}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// The context a model really runs with. Ollama 0.40.18's /api/ps says 4096 for a model at its default on this Mac,
// but starts the MLX runner with --ctx-size 0, which means the model's full context, so the runner's command line
// decides (Ollama's GGUF runner gets a blob path instead of the name, and /api/ps is right for it).
export async function runnerContext(name, reported) {
  const lines = execFileSync('/bin/ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n');
  const line = lines.find((l) => / runner /.test(l) && l.includes(`--model ${name} `)) ?? lines.find((l) => /lib\/ollama\/llama-server /.test(l));
  const ctx = line && Number(line.match(/(?:--ctx-size|\s-c) (\d+)/)?.[1]);
  if (ctx === 0) return Object.entries((await api('/api/show', { model: name })).model_info ?? {}).find(([k]) => k.endsWith('.context_length'))?.[1] ?? reported;
  return ctx || reported;
}

// Loads exactly one model, fresh, at the chosen context, and checks the loaded size against the cap. A set context is
// the same weights under a second name with that num_ctx, since the OpenAI-style API that harnesses use can't set it.
// Reloading before each attempt empties the server's prompt cache, so no attempt starts with another's prompt cached.
export async function loadModel(model, ctx) {
  const tags = (await api('/api/tags')).models ?? [], want = model.includes(':') ? model : `${model}:latest`;
  if (!tags.some((m) => m.name === want)) throw new Error(`${model} isn't installed`);
  let name = want;
  if (CTX[ctx]) {
    name = `${want}-nocap${ctx}`;
    if (!tags.some((m) => m.name === name)) await api('/api/create', { model: name, from: want, parameters: { num_ctx: CTX[ctx] }, stream: false });
  }
  for (const m of (await api('/api/ps')).models ?? []) await api('/api/generate', { model: m.name, keep_alive: 0 });
  const runners = () => { try { return execFileSync('/usr/bin/pgrep', ['-f', 'ollama runner|lib/ollama/llama-server'], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  for (let i = 0; i < 300 && (((await api('/api/ps')).models ?? []).length || runners()); i++) await new Promise((r) => setTimeout(r, 200));
  await api('/api/generate', { model: name, keep_alive: '60m' });
  const ps = (await api('/api/ps')).models?.find((m) => m.name === name);
  if (!ps) throw new Error(`${name} didn't load`);
  const format = tags.find((m) => m.name === want).details?.format;
  mapped.gb = format === 'gguf' ? tags.find((m) => m.name === want).size / 1e9 : 0;
  // Right after a load another runner can still be exiting, so a high reading is taken again before it counts.
  let loadedGB = Math.max(ps.size / 1e9, runnerGB());
  for (let i = 0; i < 6 && loadedGB > MAX_GB; i++) { await new Promise((r) => setTimeout(r, 5000)); loadedGB = Math.max(ps.size / 1e9, runnerGB()); }
  if (loadedGB > MAX_GB) { await api('/api/generate', { model: name, keep_alive: 0 }); throw new Error(`${name} takes ${loadedGB.toFixed(1)} GB loaded: over the ${MAX_GB} GB limit`); }
  return { name, format, engine: ps.runner ?? null, numCtx: await runnerContext(name, ps.context_length), reportedCtx: ps.context_length, loadedGB: Number(loadedGB.toFixed(2)) };
}

// The model's memory: the runner's footprint (MLX's weights and KV cache are Metal allocations, which count there and
// not in RSS) plus, for GGUF, the weights file when llama-server maps it from disk. Ollama loads the file into memory
// instead when it expects a partial GPU offload (`--load-mode none`), and then the weights are already in the footprint.
// The cap applies to the model as loaded.
// During a run llama-server also keeps old prompts in RAM (up to 8 GiB by default), which macOS can swap out, so that
// growth is recorded rather than stopped; an attempt stops only when macOS reports critical memory pressure or the
// disk that holds swap runs low, since this Mac froze once when a model outgrew its memory.
const runnerPeak = { gb: 0 };
const mapped = { gb: 0 };
export const mapsWeights = (cmd) => !/--load-mode none|--no-mmap/.test(cmd);
export function runnerGB() {
  const out = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  const pids = out('/usr/bin/pgrep', ['-f', 'ollama runner|lib/ollama/llama-server']).trim().split('\n').filter(Boolean);
  return (pids.some((p) => mapsWeights(out('/bin/ps', ['-o', 'command=', '-p', p]))) ? mapped.gb : 0) + pids.reduce((a, p) => {
    const m = out('/usr/bin/footprint', ['-p', p]).match(/phys_footprint: ([\d.]+) (KB|MB|GB)/);
    return a + (m ? Number(m[1]) * { KB: 1e-6, MB: 1e-3, GB: 1 }[m[2]] : 0);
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
  for (const e of entries) if (e.request) n = e.status === 400 && /context length/i.test(e.error ?? '') ? n + 1 : 0;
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
  const proxy = await startProxy({ target: OLLAMA, log, model });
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
