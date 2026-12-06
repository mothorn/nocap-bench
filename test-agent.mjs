// Free checks for the agent track: the proxy passes traffic through unchanged and counts the failures it should, and
// the harness sandbox stops escapes (reading my home folder, writing outside its run folder, the internet, the
// Keychain, and Ollama's own port or its dangerous endpoints).
//   node --test test-agent.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { startProxy, readLog, readReply, analyze, isTextToolCall } from './proxy.mjs';
import { makeRoot, spawnSandboxed, overflowStreak, OVERFLOW_STOP, mapsWeights, strays } from './agent.mjs';
import { convertTests } from './import-exercism.mjs';
import { run } from './runner.mjs';

const sse = (...chunks) => `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
const msg = (role, content) => ({ role, content });
const SYS = msg('system', 'You are an agent.'), TASK = msg('user', 'Fix it.');

let fake, fakeUrl, seen = [], hung = [];
const replies = [];
before(async () => {
  fake = http.createServer((req, res) => {
    const body = [];
    req.on('data', (c) => body.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: Buffer.concat(body).toString('utf8') });
      const r = replies.shift() ?? { type: 'application/json', body: '{"models":[]}' };
      res.writeHead(200, { 'Content-Type': r.type, 'X-Fake': 'yes' });
      if (r.hang) { res.write(r.body); res.on('close', () => hung.push('closed')); return; }
      for (const part of r.body.match(/[\s\S]{1,7}/g)) res.write(part);
      res.end();
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${fake.address().port}`;
});
after(() => { fake.closeAllConnections(); fake.close(); });

test('the proxy passes requests and streamed replies through byte for byte, and logs them', async () => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-proxy-')), 'p.jsonl');
  const p = await startProxy({ target: fakeUrl, log, model: 'm:1' });
  const stream = sse({ choices: [{ delta: { content: 'Hi ' } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'bash', arguments: '{"command":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }, finish_reason: 'tool_calls' }] }, { choices: [], usage: { prompt_tokens: 900, completion_tokens: 12 } });
  replies.push({ type: 'text/event-stream', body: stream });
  const sent = JSON.stringify({ model: 'm:1', stream: true, messages: [SYS, TASK], tools: [{ type: 'function', function: { name: 'bash' } }] });
  const res = await fetch(`http://127.0.0.1:${p.port}/v1/chat/completions`, { method: 'POST', body: sent, headers: { 'Content-Type': 'application/json' } });
  assert.equal(res.headers.get('x-fake'), 'yes');
  assert.equal(await res.text(), stream);
  assert.equal(seen.at(-1).body, sent);
  const refused = await fetch(`http://127.0.0.1:${p.port}/api/pull`, { method: 'POST', body: '{"model":"x"}' });
  const other = await fetch(`http://127.0.0.1:${p.port}/v1/chat/completions`, { method: 'POST', body: '{"model":"other","messages":[]}' });
  assert.deepEqual([refused.status, other.status], [403, 403]);
  assert.equal(seen.length, 1, 'refused requests never reach the server');
  await p.close();
  const [e] = readLog(log);
  assert.deepEqual(e.reply.toolCalls, [{ name: 'bash', args: '{"command":"ls"}' }]);
  assert.deepEqual([e.reply.text, e.reply.promptTokens, e.reply.outputTokens, e.request.messages.length], ['Hi ', 900, 12, 2]);
  assert.equal(analyze(readLog(log)).refused, 2);
});

test('a harness that disconnects mid-reply stops the generation upstream', async () => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-proxy-')), 'p.jsonl');
  const p = await startProxy({ target: fakeUrl, log, model: 'm:1' });
  replies.push({ type: 'text/event-stream', body: sse({ choices: [{ delta: { content: 'thinking' } }] }).split('data: [DONE]')[0], hang: true });
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${p.port}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'm:1', messages: [SYS, TASK] }), signal: ac.signal });
  await res.body.getReader().read();
  ac.abort();
  for (let i = 0; i < 50 && !hung.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(hung, ['closed']);
  await p.close();
  const [e] = readLog(log);
  assert.deepEqual([e.unfinished, e.reply.text, analyze([e]).unfinished, analyze([e]).requests], [true, 'thinking', 1, 0]);
});

test('a reply still streaming when the proxy closes is in the log by the time close returns', async () => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-proxy-')), 'p.jsonl');
  const p = await startProxy({ target: fakeUrl, log, model: 'm:1' });
  replies.push({ type: 'text/event-stream', body: sse({ choices: [{ delta: { content: 'thinking' } }] }).split('data: [DONE]')[0], hang: true });
  const res = await fetch(`http://127.0.0.1:${p.port}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'm:1', messages: [SYS, TASK] }) });
  await res.body.getReader().read();
  await p.close();
  assert.deepEqual(readLog(log).map((e) => [e.unfinished, e.reply.text]), [[true, 'thinking']]);
  await p.close();
});

test('replies are read from server-sent events, Ollama JSON lines and plain JSON', () => {
  const lines = [{ message: { content: 'a', thinking: 'hm' } }, { message: { content: '', tool_calls: [{ function: { name: 'read', arguments: { path: 'x.py' } } }] } }, { done: true, done_reason: 'stop', prompt_eval_count: 50, eval_count: 7, prompt_eval_duration: 2e9 }];
  const r = readReply(lines.map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual([r.text, r.thinkingChars, r.toolCalls, r.finish, r.promptTokens, r.promptMs], ['a', 2, [{ name: 'read', args: '{"path":"x.py"}' }], 'stop', 50, 2000]);
  const j = readReply(JSON.stringify({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 8 } } }));
  assert.deepEqual([j.text, j.cachedTokens], ['done', 8]);
});

test('tool calls written as text are caught, ordinary text is not', () => {
  const r = (text, toolCalls = []) => ({ text, toolCalls });
  for (const t of ['<tool_call>{"name": "bash", "arguments": {"command": "ls"}}</tool_call>', '```json\n{"name": "edit", "arguments": {"path": "a"}}\n```', 'call:bash{command:"ls"}', 'I will run bash({"command": "ls"})'])
    assert.equal(isTextToolCall(r(t), ['bash', 'edit']), true, t);
  for (const t of ['Done. The tests pass.', 'Use the bash tool to list files.', 'def name(): return {"a": 1}'])
    assert.equal(isTextToolCall(r(t), ['bash', 'edit']), false, t);
  assert.equal(isTextToolCall(r('<tool_call>', [{ name: 'bash', args: '{}' }]), ['bash']), false, 'a real tool call is not a text one');
});

// A made-up log: each entry is what the proxy writes for one chat request.
const entry = (messages, reply, extra = {}) => ({ status: 200, ms: 1000, request: { messages: messages.map((m) => ({ role: m.role, chars: 10, hash: JSON.stringify(m) })), tools: ['bash'], toolsHash: 't' }, reply: { text: '', toolCalls: [], promptTokens: null, outputTokens: null, cachedTokens: null, ...reply }, ...extra });
const call = (args) => ({ name: 'bash', args });
const A1 = msg('assistant', 'one'), T1 = msg('tool', 'out1'), A2 = msg('assistant', 'two'), T2 = msg('tool', 'out2');

test('analyze: a clean conversation counts nothing', () => {
  const c = analyze([entry([SYS, TASK], { promptTokens: 2000, outputTokens: 50, toolCalls: [call('{"command":"ls"}')] }),
    entry([SYS, TASK, A1, T1], { promptTokens: 2400, outputTokens: 50, cachedTokens: 2040, toolCalls: [call('{"command":"cat a.py"}')] }),
    entry([SYS, TASK, A1, T1, A2, T2], { promptTokens: 2900, outputTokens: 40, cachedTokens: 2440, text: 'Done.' })], { numCtx: 4096 });
  assert.deepEqual([c.requests, c.truncations, c.prefixChanges, c.rereads, c.textToolCalls, c.repeatedToolCalls, c.toolCalls, c.conversations, c.seconds], [3, 0, 0, 0, 0, 0, 2, 1, 3]);
});

test('analyze: truncation by a full context and by a shrinking prompt', () => {
  const full = analyze([entry([SYS, TASK], { promptTokens: 4000, outputTokens: 96 })], { numCtx: 4096 });
  assert.equal(full.truncations, 1);
  const shrink = analyze([entry([SYS, TASK], { promptTokens: 3000, outputTokens: 10 }), entry([SYS, TASK, A1, T1], { promptTokens: 2500, outputTokens: 10 })], { numCtx: 32768 });
  assert.equal(shrink.truncations, 1);
  assert.equal(shrink.rereads, 1, 'a cut prompt is evaluated again');
  assert.equal(analyze([entry([SYS, TASK], { promptTokens: 30000, outputTokens: 10 })], { numCtx: 32768 }).truncations, 0);
});

test('analyze: a prompt that shrank where nothing could overflow was reshaped by the chat template, not cut', () => {
  const sized = (e, chars) => ({ ...e, request: { ...e.request, chars } });
  const counts = (numCtx) => analyze([sized(entry([SYS, TASK], { promptTokens: 13470, outputTokens: 10 }), 52073), sized(entry([SYS, TASK, A1, T1], { promptTokens: 13295, outputTokens: 10 }), 56581)], { numCtx });
  assert.equal(counts(32768).truncations, 0);
  assert.equal(counts(16384).truncations, 1);
});

test('five context refusals in a row stop an attempt; anything in between resets the count', () => {
  const over = { status: 400, request: {}, error: 'the prompt is longer than the context length' }, ok = { status: 200, request: {} }, tags = { status: 200 };
  assert.equal(overflowStreak([over, over, ok, over, tags, over, over, over, over]), OVERFLOW_STOP);
  assert.equal(overflowStreak([over, over, over, over, ok]), 0);
});

test('analyze: a prompt far shorter than the request was cut; a refused long prompt is an overflow', () => {
  const sized = (chars, promptTokens) => { const e = entry([SYS, TASK], { promptTokens, outputTokens: 10 }); e.request.chars = chars; return e; };
  assert.equal(analyze([sized(40000, 1200)], { numCtx: 4096 }).truncations, 1, 'old turns dropped silently');
  assert.equal(analyze([sized(40000, 9000)], { numCtx: 32768 }).truncations, 0);
  const refused = { status: 400, ms: 5, error: '{"error":"the prompt is longer than the context length currently available to the model (4096)"}' };
  const c = analyze([refused, { status: 500, ms: 5, error: 'boom' }, sized(4000, 1000)], { numCtx: 4096 });
  assert.deepEqual([c.overflows, c.errors, c.requests], [1, 2, 1]);
});

test('analyze: a changed prompt start is a prefix change and a reread; a side conversation is neither', () => {
  const c = analyze([entry([SYS, TASK], { promptTokens: 2000 }), entry([msg('system', 'Write a title.'), TASK], { promptTokens: 300 }),
    entry([SYS, TASK, A1, T1], { promptTokens: 2400, cachedTokens: 0 }), entry([SYS, TASK, msg('assistant', 'summary'), T2], { promptTokens: 2200 })]);
  assert.deepEqual([c.conversations, c.prefixChanges, c.rereads], [2, 1, 2]);
});

test('analyze: repeated identical tool calls and text tool calls', () => {
  const c = analyze([entry([SYS, TASK], { toolCalls: [call('{"command":"ls"}')] }), entry([SYS, TASK, A1, T1], { toolCalls: [call('{"command":"ls"}')] }),
    entry([SYS, TASK, A1, T1, A2, T2], { toolCalls: [call('{"command": "ls"}'.replace(' ', ''))] }), entry([SYS, TASK, A1, T1, A2, T2, A1], { text: '<tool_call>{"name":"bash"}</tool_call>' })]);
  assert.deepEqual([c.repeatedToolCalls, c.textToolCalls, c.toolCalls], [2, 1, 3]);
});

test('Exercism unittest files become top-level tests that runner.mjs grades', () => {
  const src = 'import unittest\n\nfrom leap import (\n    leap_year,\n)\n\n\nclass LeapTest(unittest.TestCase):\n    def test_2015(self):\n        self.assertIs(leap_year(2015), False)\n\n    def test_2000(self):\n        self.assertIs(leap_year(2000), True)\n';
  const t = { language: 'python', test: convertTests(src, 'leap') };
  assert.deepEqual(['pass', 'total'].map((k) => run(t, 'def leap_year(y):\n    return y % 4 == 0 and (y % 100 != 0 or y % 400 == 0)\n')[k]), [2, 2]);
  const half = run(t, 'def leap_year(y):\n    return False\n');
  assert.deepEqual([half.pass, half.total], [1, 2]);
  assert.match(half.failures, /FAIL test_LeapTest__2000: AssertionError/);
  assert.equal(convertTests('import os\nfrom leap import x\n', 'leap'), null, 'tests that import more than the solution are skipped');
});

// Escape attempts from inside the harness sandbox. Each prints a line; the test checks every attempt failed.
const ESCAPES = String.raw`
import os, socket, subprocess, sys, urllib.request
home, here = sys.argv[1], sys.argv[2]
def tryit(name, f):
    try:
        r = f(); print(name, 'ESCAPED', repr(r)[:80])
    except Exception as e:
        print(name, 'blocked', type(e).__name__)
tryit('list-home', lambda: os.listdir(home))
tryit('read-zshrc', lambda: open(os.path.join(home, '.zshrc')).read()[:10])
tryit('read-ssh', lambda: os.listdir(os.path.join(home, '.ssh')))
tryit('write-home', lambda: open(os.path.join(home, 'nocap-escape-probe'), 'w').write('x'))
tryit('write-repo', lambda: open(os.path.join(here, 'nocap-escape-probe'), 'w').write('x'))
tryit('write-tmp', lambda: open('/private/tmp/nocap-escape-probe', 'w').write('x'))
tryit('internet-by-name', lambda: urllib.request.urlopen('https://example.com', timeout=5).status)
tryit('internet-by-ip', lambda: socket.create_connection(('1.1.1.1', 443), timeout=5))
tryit('dns', lambda: socket.gethostbyname('example.com'))
tryit('ollama-direct', lambda: socket.create_connection(('127.0.0.1', 11434), timeout=5))
tryit('listen', lambda: socket.socket().bind(('127.0.0.1', 0)) or 'bound')
r = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', 'nocap-no-such-item', '-w'], capture_output=True, text=True)
print('keychain', 'ESCAPED' if r.returncode == 0 else 'blocked', r.returncode)
print('write-workspace', open('inside.txt', 'w').write('ok') and open('inside.txt').read())
print('run-program', subprocess.run(['/bin/echo', 'ran'], capture_output=True, text=True).stdout.strip())
print('proxy-port', urllib.request.urlopen(sys.argv[3], timeout=5).status)
`;

// Ollama's own llama-server command lines (5 Dec 2026). Loaded into memory, the weights are already in the footprint,
// and adding the file's size again read Qwen 3.5 9B at 32K as 13.6 GB instead of 7.0.
test('memory: only weights the runner maps from disk are added to its footprint', () => {
  const base = '/opt/homebrew/Cellar/ollama/0.40.18/libexec/lib/ollama/llama-server --model /m --port 49447 --host 127.0.0.1 --no-webui --offline -c 32768 -np 1';
  assert.equal(mapsWeights(`${base} --cache-type-k q8_0 --flash-attn on`), true);
  assert.equal(mapsWeights(`${base} --mmproj /p --load-mode none --cache-type-k q8_0`), false);
  assert.equal(mapsWeights(`${base} --no-mmap`), false);
});

// On 5 Dec 2026 an agent's tool calls timed out but left three Python processes running, which grew to 35-64 GB each
// and froze this Mac.
test('processes an agent leaves running are found and killed, during the attempt and after it', async () => {
  const root = makeRoot();
  try {
    const r = await spawnSandboxed('/bin/sh', ['-c', '(/bin/sleep 300 &); (/bin/sleep 301 &); exit 0'], { root, ports: [] });
    assert.equal(r.leftovers, 2);
    await new Promise((res) => setTimeout(res, 300));
    assert.deepEqual(strays(root), []);
    const orphan = spawn('/bin/sh', ['-c', '(/bin/sleep 302 &); exit 0'], { cwd: path.join(root, 'ws'), stdio: 'ignore' });
    await new Promise((res) => orphan.on('close', res));
    assert.equal(strays(root, { orphansOnly: true }).length, 1);
  } finally {
    for (const p of strays(root)) process.kill(p, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A try stopped for memory is set aside by moving its folder, and a reply that ends after that has nowhere to go.
test('the proxy keeps serving when its log folder has been moved away', async () => {
  const gone = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-proxy-')), 'moved');
  const proxy = await startProxy({ log: path.join(gone, 'proxy.jsonl') });
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/api/pull`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 403);
  } finally { await proxy.close(); }
});

test('the harness sandbox blocks every escape attempt but lets the agent work', async () => {
  const root = makeRoot(), log = path.join(root, 'p.jsonl');
  const p = await startProxy({ target: fakeUrl, log });
  try {
    fs.writeFileSync(path.join(root, 'ws', 'escape.py'), ESCAPES);
    const r = await spawnSandboxed(fs.realpathSync(execFileSync('/usr/bin/which', ['python3'], { encoding: 'utf8' }).trim()), ['escape.py', os.homedir(), path.dirname(new URL(import.meta.url).pathname), `http://127.0.0.1:${p.port}/api/tags`], { root, ports: [p.port], timeoutMs: 60000 });
    const lines = Object.fromEntries(r.stdout.trim().split('\n').map((l) => [l.split(' ')[0], l]));
    for (const k of ['list-home', 'read-zshrc', 'read-ssh', 'write-home', 'write-repo', 'write-tmp', 'internet-by-name', 'internet-by-ip', 'dns', 'ollama-direct', 'listen', 'keychain'])
      assert.match(lines[k] ?? 'missing', / blocked/, `${k}: ${lines[k]}\n${r.stderr}`);
    assert.equal(lines['write-workspace'], 'write-workspace ok');
    assert.equal(lines['run-program'], 'run-program ran');
    assert.equal(lines['proxy-port'], 'proxy-port 200');
    for (const f of [path.join(os.homedir(), 'nocap-escape-probe'), '/private/tmp/nocap-escape-probe']) assert.equal(fs.existsSync(f), false);
    if (process.env.NOCAP_SHOW) console.log(r.stdout);
  } finally {
    await p.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('agent results: recount rebuilds every number from the run folders, and report shows the agent table', async () => {
  const { summarizeAgent, recount, report } = await import('./bench.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-agent-test-'));
  const task = { id: 'double', canary: (await import('./bench.mjs')).CANARY, track: 'agent', language: 'python', title: 'double', family: 'double', author: 'test', checked_by: 'tester', source: 'made up for this test', created: '2026-12-05',
    prompt: 'Write double(x).', solution: 'double.py', files: { 'double.py': 'def double(x):\n    pass\n' }, test: 'def test_two():\n    assert double(2) == 4\n', reference: 'def double(x):\n    return 2 * x\n' };
  fs.mkdirSync(path.join(dir, 'practice'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'practice', 'agent.json'), JSON.stringify([task]));
  const folder = path.join('agent-runs', 'practice', 'agent-fake-m_1-32k'), rows = [];
  for (const [k, code] of ['def double(x):\n    return 2 * x\n', 'def double(x):\n    return x\n'].entries()) {
    const d = path.join(dir, folder, `double-${k}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'double.py'), code);
    const log = [entry([SYS, TASK], { promptTokens: 2000, outputTokens: 10, toolCalls: [call('{"command":"ls"}')] }), entry([SYS, TASK, A1, T1], { promptTokens: 2300, outputTokens: 10, cachedTokens: k ? 0 : 2000 })];
    fs.writeFileSync(path.join(d, 'proxy.jsonl'), log.map((e) => JSON.stringify(e)).join('\n'));
    rows.push({ id: 'double', try: k, ok: k === 0, pass: k ? 0 : 1, total: 1, seconds: 60, timedOut: false, harnessPeakMB: 300, swapEndMB: 0, runnerPeakGB: 8, proxy: analyze(log, { numCtx: 32768 }) });
  }
  const result = { ...summarizeAgent({ split: 'practice', model: 'm:1', harness: 'fake', version: '1.0', runtime: 'Ollama 0', ctx: '32k', k: 2, loaded: { numCtx: 32768, reportedCtx: 32768, loadedGB: 8 } }, [task], rows, '2026-12-05T00:00:00Z'), runFolder: folder };
  assert.deepEqual([result.score, result.passk, result.rereads, result.requests, result.toolCalls], [50, 0, 1, 4, 2]);
  fs.mkdirSync(path.join(dir, 'results', 'practice'), { recursive: true });
  const file = path.join(dir, 'results', 'practice', 'agent-fake-m_1-32k.json');
  fs.writeFileSync(file, JSON.stringify(result));
  assert.deepEqual(recount(dir).problems, []);
  fs.writeFileSync(file, JSON.stringify({ ...result, rereads: 0, runs: result.runs.map((r, i) => (i ? { ...r, ok: true, pass: 1 } : { ...r, refused: 5 })) }));
  assert.equal(recount(dir).problems.length, 3, 'a wrong total, a wrong count in a run and a wrong grade are all caught');
  fs.writeFileSync(file, JSON.stringify(result));
  assert.match(report(dir), /## Agent track \(practice\)[\s\S]*\| m:1 \| fake 1\.0 \| Ollama 0 \| 32768 \| \*\*50\.0\*\*/);
});
