// Measuring proxy for the agent track. It sits between a coding agent and the local model server, passes every
// request and reply through unchanged, and logs one JSON line per request. analyze() counts, from that log alone, the
// failures that silently break local agents, so every number in a result can be recomputed from the log.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const hash = (x) => crypto.createHash('sha256').update(JSON.stringify(x ?? null)).digest('hex').slice(0, 16);
const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

// One hash per message, so a later request can be checked for the same start without storing the conversation.
export function readRequest(body) {
  const j = parse(body);
  if (!Array.isArray(j?.messages)) return null;
  return {
    model: j.model,
    messages: j.messages.map((m) => ({ role: m.role, chars: JSON.stringify(m).length, hash: hash(m) })),
    tools: (j.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean),
    toolsHash: hash(j.tools ?? []),
    chars: body.length,
  };
}

// The reply, from OpenAI-style server-sent events or one JSON object. llama.cpp's server adds its timings, and reports
// an error that happens mid-stream (such as the GPU running out of memory) as an event after a 200 status.
export function readReply(body) {
  const r = { text: '', thinkingChars: 0, toolCalls: [], finish: null, promptTokens: null, outputTokens: null, cachedTokens: null, promptMs: null, error: null };
  const parts = /^\s*data:/m.test(body) ? body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter((l) => l && l !== '[DONE]').map(parse) : [parse(body)];
  const byIndex = new Map();
  for (const p of parts.filter(Boolean)) {
    const c = p.choices?.[0], d = c?.delta ?? c?.message;
    if (d) {
      r.text += d.content ?? '';
      r.thinkingChars += (d.reasoning ?? d.reasoning_content ?? '').length;
      for (const [i, t] of (d.tool_calls ?? []).entries()) {
        const k = t.index ?? (c?.delta ? i : byIndex.size), cur = byIndex.get(k) ?? { name: '', args: '' };
        cur.name += t.function?.name ?? '';
        cur.args += typeof t.function?.arguments === 'string' ? t.function.arguments : JSON.stringify(t.function?.arguments ?? '');
        byIndex.set(k, cur);
      }
    }
    r.finish = c?.finish_reason ?? r.finish;
    const u = p.usage;
    if (u) [r.promptTokens, r.outputTokens, r.cachedTokens] = [u.prompt_tokens, u.completion_tokens, u.prompt_tokens_details?.cached_tokens ?? r.cachedTokens];
    if (typeof p.timings?.prompt_ms === 'number') r.promptMs = p.timings.prompt_ms;
    if (p.error) r.error = String(p.error.message ?? p.error).slice(0, 300);
  }
  r.toolCalls = [...byIndex.values()].map((t) => ({ name: t.name, args: canonical(t.args) }));
  return r;
}
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const canonical = (args) => { const j = parse(args); return j === undefined ? args : JSON.stringify(sortKeys(j)); };

// A tool call written into the reply text instead of the structured tool_calls field, so the harness never runs it.
const TEXT_CALL = /<tool_call>|<\|tool_call|<function[=\s(]|\[TOOL_CALLS\]|<\|python_tag\|>|\bcall:[\w.-]+\{|"(?:name|function)"\s*:\s*"[\w.-]+"\s*,\s*"(?:arguments|parameters|args|input)"\s*:/;
export function isTextToolCall(reply, tools = []) {
  if (reply.toolCalls.length || !reply.text) return false;
  return TEXT_CALL.test(reply.text) || tools.some((t) => new RegExp(`(?:^|[\\s\`])${t.replace(/\W/g, '\\$&')}\\s*\\(\\s*\\{`, 'm').test(reply.text));
}

// Only what a harness needs to list models and chat. The rest of Docker Model Runner's API would let an agent download
// from the internet (pull), delete models, change a model's context, or load or unload models on a Mac that holds one,
// so it's refused, and so is any chat with a model other than the one under test.
const ALLOWED = /^(?:(?:GET|HEAD) \/engines\/v1\/models(?:\/[^?]*)?|POST \/engines\/v1\/chat\/completions)(?:\?.*)?$/;
export function refusal(method, url, body, model) {
  if (!ALLOWED.test(`${method} ${url}`)) return 'endpoint not allowed';
  const asked = method === 'POST' ? parse(body)?.model : undefined;
  return model && asked !== undefined && asked !== model ? `model ${String(asked).slice(0, 80)} is not the one under test` : null;
}

export function startProxy({ target = 'http://127.0.0.1:12434', log, model = null }) {
  const up = new URL(target);
  // A try stopped for memory is set aside by moving its folder, and a reply that ends after that has nowhere to go.
  const append = (line) => { try { fs.appendFileSync(log, line); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
  let n = 0;
  const pending = new Set(), open = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [], t0 = performance.now();
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks), at = new Date().toISOString(), i = n++;
      const refused = refusal(req.method, req.url, body.toString('utf8'), model);
      if (refused) {
        append(`${JSON.stringify({ n: i, at, method: req.method, path: req.url, status: 403, refused })}\n`);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `refused by the NoCap Bench proxy: ${refused}` }));
      }
      let back = [], first = null, status = null, done = false;
      const record = (extra = {}) => {
        if (done) return;
        done = true;
        open.delete(record);
        const request = readRequest(body.toString('utf8')), entry = { n: i, at, method: req.method, path: req.url, status, ms: Math.round(performance.now() - t0), firstByteMs: Math.round(first ?? 0) };
        if (request) Object.assign(entry, { request, reply: readReply(Buffer.concat(back).toString('utf8')) });
        if (status !== 200) entry.error = Buffer.concat(back).toString('utf8').slice(0, 300);
        append(`${JSON.stringify(Object.assign(entry, extra))}\n`);
      };
      open.add(record);
      const out = http.request({ host: up.hostname, port: up.port, method: req.method, path: req.url, headers: { ...req.headers, host: up.host } }, (r) => {
        status = r.statusCode;
        res.writeHead(r.statusCode, r.headers);
        r.on('data', (c) => { first ??= performance.now() - t0; back.push(c); res.write(c); });
        r.on('end', () => { res.end(); record(); });
        r.on('error', () => res.destroy());
      });
      // A harness that is stopped or gives up must not leave the model generating for nobody. What it got so far is
      // logged as unfinished.
      pending.add(out);
      out.on('close', () => pending.delete(out));
      res.on('close', () => { if (!res.writableFinished) { record({ unfinished: true }); out.destroy(); } });
      out.on('error', (e) => {
        record({ status: status ?? 0, error: e.message });
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      out.end(body);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => { for (const rec of open) rec({ unfinished: true }); for (const o of pending) o.destroy(); server.closeAllConnections(); server.close(r); }) })));
}

export const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// Counts from the log. A conversation is the requests that share their first two messages (system prompt and task), so
// side requests such as title generation don't count as breaking the main one.
//   truncations    requests the server cut without telling the harness: the prompt plus reply filled the loaded
//                  context (numCtx), or the prompt shrank although the conversation only grew and might no longer fit,
//                  or the prompt has fewer tokens than an eighth of the request's characters (code and JSON run about 4
//                  characters a token)
//   overflows      requests the server refused because the prompt didn't fit (llama.cpp's server answers 400; a server
//                  that drops older messages silently instead counts as a truncation)
//   prefixChanges  requests that don't start with everything the previous request of the conversation sent, so the
//                  server's prompt cache can't be reused
//   rereads        requests that made the server evaluate most of a long prompt again (cached tokens, when the server
//                  reports them, else a prefix change); the first request of each conversation is a read, not a reread
//   textToolCalls  tool calls written into the reply text instead of the tool_calls field
//   repeatedToolCalls  a tool call identical (name and arguments) to the conversation's previous tool call
//   unfinished     replies still being generated when the harness stopped or was stopped (not counted as requests)
// A refusal for length, in llama.cpp's words ("exceeds the available context size") or those of the logs saved before
// 10 Dec 2026 ("longer than the context length").
export const tooLong = (e) => e.status === 400 && /context (?:length|size)/i.test(e.error ?? '');
export function analyze(entries, { numCtx = null, margin = 64 } = {}) {
  const chats = entries.filter((e) => e.request && e.reply && e.status === 200 && !e.unfinished && !e.reply.error);
  const convs = new Map(), c = { requests: chats.length, truncations: 0, prefixChanges: 0, rereads: 0, textToolCalls: 0, repeatedToolCalls: 0, toolCalls: 0,
    refused: entries.filter((e) => e.refused).length, overflows: entries.filter(tooLong).length,
    unfinished: entries.filter((e) => e.unfinished).length, errors: entries.filter((e) => (e.status !== 200 && !e.refused) || (!e.unfinished && e.reply?.error)).length };
  for (const e of chats) {
    const { messages, toolsHash, tools } = e.request, rep = e.reply, key = hash(messages.slice(0, 2).map((m) => m.hash));
    const prev = convs.get(key), pm = prev?.e.request.messages;
    const extendsPrev = prev && prev.e.request.toolsHash === toolsHash && messages.length >= pm.length && pm.every((m, i) => messages[i].hash === m.hash);
    // The server drops turns only from a prompt that doesn't fit. A shrink that couldn't have overflowed is the chat
    // template's doing (Qwen's drops earlier reasoning once a new user message arrives).
    // shortcut: assumes at most one token per character of added text (code and English), revisit for CJK tasks.
    const added = e.request.chars - prev?.e.request.chars, couldOverflow = !numCtx || !Number.isFinite(added) || prev.e.reply.promptTokens + added + 16 * (messages.length - pm.length) >= numCtx - margin;
    const cut = (numCtx && rep.promptTokens != null && rep.promptTokens + (rep.outputTokens ?? 0) >= numCtx - margin)
      || (extendsPrev && messages.length > pm.length && rep.promptTokens != null && prev.e.reply.promptTokens != null && rep.promptTokens < prev.e.reply.promptTokens && couldOverflow)
      || (rep.promptTokens != null && rep.promptTokens < e.request.chars / 8);
    if (cut) c.truncations++;
    if (prev && !extendsPrev) c.prefixChanges++;
    if (prev && rep.promptTokens >= 1024 && (rep.cachedTokens != null ? rep.cachedTokens < rep.promptTokens / 2 : !extendsPrev || cut)) c.rereads++;
    if (isTextToolCall(rep, tools)) c.textToolCalls++;
    let last = prev?.lastCall ?? null;
    for (const t of rep.toolCalls) {
      c.toolCalls++;
      if (last && last.name === t.name && last.args === t.args) c.repeatedToolCalls++;
      last = t;
    }
    convs.set(key, { e, lastCall: last });
  }
  const ms = chats.map((e) => e.ms);
  return { ...c, conversations: convs.size, seconds: ms.reduce((a, b) => a + b, 0) / 1000, secondsPerRequest: ms.length ? ms.reduce((a, b) => a + b, 0) / ms.length / 1000 : null,
    maxPromptTokens: Math.max(0, ...chats.map((e) => e.reply.promptTokens ?? 0)), outputTokens: chats.reduce((a, e) => a + (e.reply.outputTokens ?? 0), 0) };
}
