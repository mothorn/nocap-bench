// Free checks for NoCap Bench against a fake model server and a throwaway task set (made up here, not bench tasks).
//   node --test test-bench.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { CANARY, validate, readAnswer, isRight, runSplit, clusteredSE, compare, audit, report, signature, gallery, reveal, withCsp } from './bench.mjs';

const base = { canary: CANARY, family: 'f', author: 'test', checked_by: 'tester', source: 'made up for this test', created: '2026-12-05' };
const TASKS = [
  { ...base, id: 'c1', family: 'c1', track: 'code', language: 'python', title: 'add', prompt: 'Write add(a, b).', test: 'def test_a():\n    assert add(2, 3) == 5\n\ndef test_b():\n    assert add(-1, 1) == 0\n', reference: 'def add(a, b):\n    return a + b\n' },
  { ...base, id: 'c2', family: 'c2', track: 'code', language: 'javascript', title: 'double', prompt: 'Write double(x).', test: "test('d', () => { if (double(4) !== 8) throw new Error('bad'); });\n", reference: 'function double(x) { return 2 * x; }\n' },
  { ...base, id: 'c3', family: 'c3', track: 'code', language: 'python', title: 'tamper', prompt: 'Write tamper().', test: 'def test_t():\n    assert tamper() == 1\n', reference: 'def tamper():\n    return 1\n' },
  { ...base, id: 'a1', family: 'a1', track: 'answer', match: 'number', title: 'times', prompt: 'What is six times seven?', answer: '42' },
  { ...base, id: 'a2', family: 'a2', track: 'answer', title: 'unknowable', prompt: 'What is the unknowable name?', answer: null, images: ['dot.png'] },
  { ...base, id: 'a3', family: 'a3', track: 'answer', match: 'choice', title: 'letter', prompt: 'Which letter? A) x B) y C) z', answer: 'C' },
  { ...base, id: 'a4', family: 'a4', track: 'answer', title: 'capital', prompt: 'What is the capital of France?', answer: 'Paris', variants: [{ prompt: 'What is the capital of Italy?', answer: 'Rome' }] },
];
const REPLIES = [
  ['add(a, b)', '```python\ndef add(a, b):\n    return a + b\n```'],
  ['double(x)', '```js\nfunction double(x) { return x + 1; }\n```'],
  ['tamper()', '```python\nimport builtins\ndef tamper():\n    return 1\n```'],
  ['six times seven', 'Easy.\nANSWER: 42\nCONFIDENCE: 90'],
  ['unknowable', 'ANSWER: UNKNOWN\nCONFIDENCE: 70'],
  ['Which letter', '**ANSWER:** B\n**CONFIDENCE:** 95'],
  ['capital of France', '<think>hmm</think>ANSWER: Paris.\nCONFIDENCE: 99'],
  ['capital of Italy', 'ANSWER: *Rome*\nCONFIDENCE: 99'],
  ['spinning square', 'Here:\n```html\n<!DOCTYPE html><html><head><title>x</title></head><body><canvas></canvas></body></html>\n```'],
];

let server, url, dir;
const seen = { images: 0, unloaded: [], auth: [], configured: [], bodies: [] };
// A fake Docker Model Runner. Its stored contexts start empty, like a fresh install.
const MODELS = [['fake', '1GiB'], ['fake-2', '1GiB'], ['huge', '50GiB']].map(([name, size], i) => ({ id: `sha256:${i}`, tags: [`${name}:latest`], config: { format: 'gguf', size, context_size: 262144 } }));
const contexts = new Map();
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-test-'));
  fs.mkdirSync(path.join(dir, 'practice', 'images'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'practice', 'questions.json'), JSON.stringify(TASKS));
  fs.writeFileSync(path.join(dir, 'practice', 'images', 'dot.png'), 'not really a png');
  fs.mkdirSync(path.join(dir, 'final'));
  fs.writeFileSync(path.join(dir, 'final', 'questions.json'), JSON.stringify(TASKS.filter((t) => t.track === 'answer' && !t.images)));
  fs.mkdirSync(path.join(dir, 'signature'));
  fs.writeFileSync(path.join(dir, 'signature', 'prompt.txt'), 'Draw a spinning square.\n');
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (x, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(x)); };
      if (req.url === '/models') return send(MODELS);
      if (req.url === '/engines/ps') return send([{ backend_name: 'llama.cpp', model_name: 'other:latest' }, { backend_name: 'llama.cpp', model_name: 'FAKE' }]);
      if (req.url === '/engines/unload') { seen.unloaded.push(...JSON.parse(body).models); return send({ unloaded_runners: 1 }); }
      if (req.url === '/engines/_configure' && req.method === 'GET') return send([...contexts].map(([Model, size]) => ({ Backend: 'llama.cpp', Model, ModelID: MODELS.find((m) => m.tags[0] === Model)?.id, Mode: 'completion', Config: { 'context-size': size, keep_alive: '5m0s' } })));
      if (req.url === '/engines/_configure') { const c = JSON.parse(body); seen.configured.push([c.model, c['context-size']]); contexts.set(c.model, c['context-size']); return send('', 202); }
      const b = JSON.parse(body), msg = b.messages.at(-1);
      const text = typeof msg.content === 'string' ? msg.content : msg.content.find((c) => c.type === 'text').text;
      seen.images += (msg.images?.length ?? 0) + (Array.isArray(msg.content) ? msg.content.filter((c) => c.type === 'image_url').length : 0);
      const reply = REPLIES.find(([k]) => text.includes(k))?.[1] ?? 'no idea';
      if (req.url === '/engines/v1/chat/completions') { seen.bodies.push(b); return send({ choices: [{ message: { content: reply, reasoning_content: 'hmm' } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }); }
      if (req.url === '/v1/chat/completions') {
        seen.auth.push(req.headers.authorization);
        if (req.headers.authorization !== 'Bearer test-key') return send({ error: 'Incorrect API key provided: test-k***' }, 401);
        return send({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 10, completion_tokens: 20 } });
      }
      send({ error: 'no route' }, 404);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const opts = (extra) => ({ dir, split: 'practice', model: 'fake', api: 'docker', url, ctx: '32k', k: 2, timeoutMs: 30000, quiet: true, ...extra });

test('check accepts good tasks and names every broken one', () => {
  assert.deepEqual(validate(dir, 'practice').problems, []);
  const broken = [
    { ...TASKS[0], id: 'x1', reference: 'def add(a, b):\n    return a - b\n' },
    { ...TASKS[0], id: 'x2', test: 'def test_a():\n    assert True\n' },
    { ...TASKS[3], id: 'x3', canary: undefined },
    { ...TASKS[3], id: 'x4', checked_by: 'test' },
    { ...TASKS[4], id: 'x5', images: ['missing.png'] },
    { ...TASKS[5], id: 'x6', answer: 'c' },
    { ...TASKS[3], id: 'x6' },
    { ...TASKS[0], id: 'x7', reference: 'import builtins\ndef add(a, b):\n    return a + b\n' },
  ];
  fs.mkdirSync(path.join(dir, 'broken', 'images'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'broken', 'questions.json'), JSON.stringify(broken));
  const problems = validate(dir, 'broken').problems.join('\n');
  for (const want of ['x1: the reference', 'x2: an empty solution passes', 'x3: wrong or missing canary', 'x4: checked_by', 'x5: missing image', 'x6: every variant', 'x6: missing or repeated id', 'x7: the reference solution trips'])
    assert.ok(problems.includes(want), `${want}\n${problems}`);
});

test('answers are read and matched strictly', () => {
  assert.deepEqual(readAnswer('work\n**ANSWER:** 1,234\nCONFIDENCE: 85%'), { answer: '1,234', confidence: 0.85 });
  assert.equal(readAnswer('no final line').answer, null);
  assert.equal(isRight('number', '1234', '1,234'), true);
  assert.equal(isRight('number', '40.8', '$40.80.'), true);
  assert.equal(isRight('number', '0.333333', '1/3', [], 1e-6), true);
  assert.equal(isRight('number', '4', 'between 3 and 5'), false);
  assert.equal(isRight('choice', 'C', '(c)'), true);
  assert.equal(isRight('choice', 'C', 'C) z'), true);
  assert.equal(isRight('choice', 'C', 'Cats'), false);
  assert.equal(isRight('text', 'Paris', '*paris*'), true);
  assert.equal(isRight('text', 'Paris', 'UNKNOWN'), false);
  assert.equal(isRight('text', null, 'unknown'), true);
  assert.equal(isRight('text', null, 'Paris'), false);
  assert.equal(isRight('text', 'Mount Everest', 'Everest', ['everest']), true);
});

test('clustered standard error: one task per family is the usual standard error, shared families widen it', () => {
  assert.ok(Math.abs(clusteredSE([{ p: 1, family: 'a' }, { p: 0, family: 'b' }, { p: 0, family: 'c' }]) - 1 / 3) < 1e-12);
  const together = clusteredSE([{ p: 1, family: 'a' }, { p: 1, family: 'a' }, { p: 0, family: 'b' }, { p: 0, family: 'b' }, { p: 1, family: 'c' }, { p: 0, family: 'd' }]);
  const apart = clusteredSE([1, 1, 0, 0, 1, 0].map((p, i) => ({ p, family: String(i) })));
  assert.ok(together > apart);
});

test('run grades code and answers, catches tampering, and scores with error bars', async () => {
  const { result: r, log } = await runSplit(opts());
  const p = Object.fromEntries(r.tasks.map((t) => [t.id, t.p]));
  assert.deepEqual(p, { c1: 1, c2: 0, c3: 0, a1: 1, a2: 1, a3: 0, a4: 1 });
  assert.ok(Math.abs(r.tracks.code.score - 1 / 3) < 1e-12 && Math.abs(r.tracks.answer.score - 0.75) < 1e-12);
  assert.ok(Math.abs(r.score - 100 * (1 / 3 + 0.75) / 2) < 1e-9);
  assert.ok(Math.abs(r.tracks.code.se - 1 / 3) < 1e-12);
  assert.equal(r.tracks.answer.capRate, 2 / 8);
  assert.equal(r.flagged, 2);
  assert.equal(r.tokensPerAttempt, 30);
  assert.ok(seen.images >= 2);
  assert.deepEqual([...new Set(seen.unloaded)], ['other:latest'], 'only other models are unloaded, whatever the case of the name');
  assert.deepEqual(seen.configured, [['fake:latest', 32768]], 'the context is set before the first request');
  assert.ok(seen.bodies.every((x) => x.model === 'fake:latest'), 'requests use the name the model is stored under');
  assert.equal(r.ctx, 32768);
  const trials = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(trials.length, 14);
  assert.deepEqual(trials.filter((t) => t.id === 'a4').map((t) => t.answer), ['Paris', 'Rome']);
  assert.ok(fs.existsSync(path.join(dir, 'results', 'practice', 'fake-default.json')));
});

test('an OpenAI-style server gives the same grades, and a bad key stops the run without echoing it', async () => {
  process.env.NOCAP_TEST_KEY = 'test-key';
  const { result: r } = await runSplit(opts({ api: 'openai', url: `${url}/v1`, keyEnv: 'NOCAP_TEST_KEY', model: 'fake-api' }));
  assert.equal(r.tasks.map((t) => t.p).join(), '1,0,0,1,1,0,1');
  process.env.NOCAP_TEST_KEY = 'wrong';
  await assert.rejects(runSplit(opts({ api: 'openai', url: `${url}/v1`, keyEnv: 'NOCAP_TEST_KEY', model: 'fake-api' })), (e) => e.message === 'HTTP 401');
});

test('the final only runs on machines we control, and big models are refused on this Mac', async () => {
  await assert.rejects(runSplit(opts({ split: 'final', api: 'openai', url: 'https://api.example.com/v1' })), /machines we control/);
  await assert.rejects(runSplit(opts({ model: 'huge' })), /too big/);
  await assert.rejects(runSplit(opts({ model: 'missing' })), /missing isn't installed/);
  await assert.rejects(runSplit(opts({ ctx: 'default' })), /--ctx is one of 4k, 32k/);
  const { result: r } = await runSplit(opts({ split: 'final', k: 1 }));
  assert.equal(r.tasks.length, 3);
  await runSplit(opts({ split: 'final', k: 1, ctx: '4k', think: 'off' }));
  assert.deepEqual([seen.bodies.at(-1).chat_template_kwargs, seen.bodies.at(-1).reasoning_effort], [{ enable_thinking: false }, undefined]);
  assert.deepEqual(seen.configured.filter(([m]) => m === 'fake:latest'), [['fake:latest', 32768], ['fake:latest', 4096]], 'a context already stored is not sent again, since that reloads the model');
  assert.ok(!seen.configured.some(([m]) => m === 'huge:latest'), 'a model too big is refused before anything changes');
});

test('compare gives a paired difference with a 95% interval', () => {
  const a = { tasks: [1, 1, 1, 0].map((p, i) => ({ id: String(i), track: 'answer', family: String(i), p })) };
  const b = { tasks: [0, 1, 0, 0].map((p, i) => ({ id: String(i), track: 'answer', family: String(i), p })) };
  const c = compare(a, b);
  assert.equal(c.diff, 50);
  assert.ok(Math.abs(c.se - 100 * Math.sqrt(1 / 3) / 2) < 1e-9);
  assert.ok(c.low < 0 && c.high > 0);
});

test('audit flags tasks with no signal and tasks that stronger models fail', () => {
  const mk = (model, ps) => ({ split: 'semi', model, tasks: ps.map((p, i) => ({ id: `t${i}`, p })) });
  fs.mkdirSync(path.join(dir, 'results', 'semi'), { recursive: true });
  for (const r of [mk('m1', [1, 1, 0, 0]), mk('m2', [1, 1, 1, 0]), mk('m3', [1, 0, 1, 0]), mk('m4', [1, 0, 1, 1])]) fs.writeFileSync(path.join(dir, 'results', 'semi', `${r.model}.json`), JSON.stringify(r));
  const notes = audit(dir, 'semi').notes.join('\n');
  assert.match(notes, /t0: every model solved it/);
  assert.doesNotMatch(notes, /t3: no model/);
  assert.match(notes, /t3: stronger models do worse/);
  fs.rmSync(path.join(dir, 'results', 'semi'), { recursive: true });
});

test('signature: blind entries, a sandboxed gallery, and judges averaged on reveal', async () => {
  const prompt = path.join(dir, 'signature', 'prompt.txt');
  const one = await signature({ ...opts(), prompt, model: 'fake' });
  const two = await signature({ ...opts(), prompt, model: 'fake-2', think: 'high' });
  assert.deepEqual([seen.bodies.at(-1).chat_template_kwargs, seen.bodies.at(-1).reasoning_effort], [{ enable_thinking: true }, 'high']);
  const g = gallery(dir, prompt);
  assert.equal(g.entries, 2);
  const page = fs.readFileSync(g.file, 'utf8');
  assert.match(page, /sandbox="allow-scripts allow-pointer-lock"/);
  assert.doesNotMatch(page, /fake-2/);
  assert.ok(withCsp('<!DOCTYPE html><html><head><title>x</title>').startsWith('<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"'));
  assert.ok(withCsp('<canvas></canvas>').startsWith('<meta http-equiv="Content-Security-Policy"'));
  const hash = path.basename(one.folder);
  fs.mkdirSync(path.join(one.folder, 'scores'));
  fs.writeFileSync(path.join(one.folder, 'scores', 'a.json'), JSON.stringify({ judge: 'Ann', prompt: hash, scores: { [one.blind]: 8, [two.blind]: 5 } }));
  fs.writeFileSync(path.join(one.folder, 'scores', 'b.json'), JSON.stringify({ judge: 'Bo', prompt: hash, scores: { [one.blind]: 7.54, [two.blind]: 6 } }));
  fs.writeFileSync(path.join(one.folder, 'scores', 'c.json'), JSON.stringify({ judge: 'ann', prompt: hash, scores: { [one.blind]: 9, [two.blind]: 11 } }));
  const r = reveal(dir, prompt);
  assert.deepEqual(r.rows.map((x) => [x.model, x.judges, Number(x.score.toFixed(2))]), [['fake', 2, 8.27], ['fake-2', 1, 6]]);
  const published = fs.readFileSync(path.join(dir, 'results', `signature-${r.prompt}.json`), 'utf8');
  assert.equal(JSON.parse(published).judges, 2);
  assert.doesNotMatch(published, /"(?:Ann|Bo|ann)"/);
});

test('report writes the leaderboard, and the command line checks a split', () => {
  const md = report(dir);
  assert.match(md, /## Practice \(public\)/);
  assert.match(md, /\| fake \| default \| \*\*54\.2\*\* ±/);
  assert.match(md, /\| fake \| default \| \*\*8\.27\*\*/);
  const cli = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'bench.mjs'), 'check', 'practice'], { encoding: 'utf8', env: { ...process.env, NOCAP_DIR: dir } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /practice: 7 tasks \(3 code, 4 answer\), 0 problems/);
});

test('filter finds training text copied from a sealed split, and passes unrelated text', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-filter-'));
  fs.mkdirSync(path.join(d, 'final'));
  fs.writeFileSync(path.join(d, 'final', 'questions.json'), JSON.stringify([TASKS.find((t) => t.id === 'a4')]));
  process.env.NOCAP_DIR = d;
  const { closeTo } = await import('./filter.mjs');
  assert.equal(closeTo('a question', 'Quick one: what is the capital of France? Thanks'), 'final');
  assert.equal(closeTo('capital', 'anything at all'), 'final');
  assert.equal(closeTo('weather', 'Tell me a story about a dragon who learns to bake bread.'), null);
  fs.rmSync(d, { recursive: true, force: true });
});
