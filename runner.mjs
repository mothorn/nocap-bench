// Runs model-written code against a task's hidden tests, sandboxed. Model code is untrusted: it runs under macOS
// sandbox-exec with no network, no writes outside its own temp folder, no reads of the home folder, no Keychain, no
// launching other programs, and a time limit. Only the pass count and short failure lines come back.
// Results come back on file descriptor 3, each line tagged with a one-time nonce that the harness takes out of the
// environment before the solution runs, so a solution that prints fake results or exits early can't pass. The harness
// reads the tests and the solution into memory and deletes both files before any of the solution runs, and it counts
// only the hidden tests' own test functions.
// Test conventions (the task writer is told these):
//   python      hidden tests are top-level, argument-free `def test_<name>():` functions (not async) using assert; each passes if it returns without raising.
//   javascript  hidden tests call test(name, fn); each passes if fn (sync or async) finishes without throwing.
//   typescript  the same as javascript, with the types stripped by Node.
// The tests run in the solution's own scope (Python: its module; JS/TS: the same module, after it), so they reach its top-level names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const which = (cmd) => fs.realpathSync(execFileSync('/usr/bin/which', [cmd], { encoding: 'utf8' }).trim());

const PY_HARNESS = `import ast, os, sys, types
def main():
    nonce = os.environ.pop('NOCAP_NONCE', '')
    write, Base, Function = os.write, BaseException, types.FunctionType
    say = lambda line: write(3, (nonce + ' ' + line + '\\n').encode())
    fmt = lambda e: (type(e).__name__ + ' ' + str(e))[:200]
    with open('tests.py') as f: tests = f.read()
    with open('solution.py') as f: solution = f.read()
    os.remove('tests.py'); os.remove('solution.py')
    names = [n.name for n in ast.parse(tests).body if isinstance(n, ast.FunctionDef) and n.name.startswith('test_')]
    tests = compile(tests, 'tests.py', 'exec')
    mod = types.ModuleType('solution'); sys.modules['solution'] = mod
    try:
        exec(compile(solution, 'solution.py', 'exec'), mod.__dict__)
    except Base as e:
        return say('CRASH ' + fmt(e))
    try:
        exec(tests, mod.__dict__)
        codes = [(n, mod.__dict__[n].__code__) for n in names]
    except Base as e:
        return say('CRASH tests: ' + fmt(e))
    sys.settrace(None); sys.setprofile(None)
    passed = 0
    for n, code in codes:
        try:
            Function(code, mod.__dict__)()
            passed += 1
        except Base as e:
            say('FAIL ' + n + ': ' + fmt(e))
    say('RESULT %d %d' % (passed, len(codes)))
main()
`;

const JS_HARNESS = (typescript) => `import fs from 'node:fs';
import { registerHooks${typescript ? ', stripTypeScriptTypes' : ''} } from 'node:module';
const nonce = process.env.NOCAP_NONCE ?? '';
delete process.env.NOCAP_NONCE;
const writeSync = fs.writeSync, apply = Reflect.apply, push = Array.prototype.push, then = Promise.prototype.then, Str = String, exit = process.exit;
const say = (line) => writeSync(3, nonce + ' ' + line + '\\n');
const clip = (e) => Str(e && e.message || e).slice(0, 200);
let source = fs.readFileSync('main.js', 'utf8');
fs.rmSync('main.js');
${typescript ? 'source = stripTypeScriptTypes(source);' : ''}
const tests = [];
globalThis.test = (name, fn) => { apply(push, tests, [[Str(name), fn]]); };
const URL_ = 'file:///nocap/main.mjs';
registerHooks({
  resolve: (spec, ctx, nextResolve) => spec === 'nocap:main' ? { url: URL_, format: 'module', shortCircuit: true } : nextResolve(spec, ctx),
  load: (url, ctx, nextLoad) => url === URL_ ? { format: 'module', source, shortCircuit: true } : nextLoad(url, ctx),
});
try { await import('nocap:main'); } catch (e) { say('CRASH ' + clip(e)); exit(0); }
let pass = 0, i = 0;
const next = () => {
  if (i >= tests.length) return say('RESULT ' + pass + ' ' + tests.length);
  const t = tests[i++], name = t[0], fn = t[1];
  const ok = () => { pass++; next(); };
  const fail = (e) => { say('FAIL ' + name + ': ' + clip(e)); next(); };
  let r;
  try { r = apply(fn, undefined, []); } catch (e) { return fail(e); }
  if (r !== null && (typeof r === 'object' || typeof r === 'function') && typeof r.then === 'function') {
    try { apply(then, r, [ok, fail]); } catch (e) { fail(e); }
  } else ok();
};
next();
`;

export const LANGUAGES = {
  python: { fences: ['python', 'py', 'python3'], bin: 'python3', args: ['-I', '-B'], harness: 'harness.py', write: (dir, code, test) => {
    fs.writeFileSync(path.join(dir, 'harness.py'), PY_HARNESS);
    fs.writeFileSync(path.join(dir, 'solution.py'), code);
    fs.writeFileSync(path.join(dir, 'tests.py'), test);
  } },
  javascript: { fences: ['javascript', 'js', 'mjs'], bin: 'node', args: ['--no-warnings'], harness: 'harness.mjs', write: (dir, code, test) => {
    fs.writeFileSync(path.join(dir, 'harness.mjs'), JS_HARNESS(false));
    fs.writeFileSync(path.join(dir, 'main.js'), `${code}\n${test}\n`);
  } },
  typescript: { fences: ['typescript', 'ts', 'mts'], bin: 'node', args: ['--no-warnings'], harness: 'harness.mjs', write: (dir, code, test) => {
    fs.writeFileSync(path.join(dir, 'harness.mjs'), JS_HARNESS(true));
    fs.writeFileSync(path.join(dir, 'main.js'), `${code}\n${test}\n`);
  } },
};

// The interpreter itself may run; nothing else may be launched.
function profile(dir, bin) {
  const home = os.homedir();
  return `(version 1)
(allow default)
(deny network*)
(deny process-exec*)
(allow process-exec (literal "${bin}"))
(deny file-write*)
(allow file-write* (subpath "${dir}") (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty") (regex #"^/dev/fd/"))
(deny file-read* (subpath "${home}"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.security.agent"))`;
}

// Things a solution to a plain function task never needs, that would let it reach the harness or fake its result.
// A solution that uses one is failed and listed for a human to look at.
const RED_FLAGS = {
  python: /\b(?:sys\s*\.\s*(?:settrace|setprofile|_getframe|_current_frames|modules)|os\s*\.\s*(?:write|dup2?|fdopen|environ|putenv)|builtins\b|__builtins__|__main__|globals\s*\(|gc\s*\.|inspect\b|ctypes\b|importlib\b|__import__|traceback\b|__traceback__|__subclasses__|__globals__|(?:f|tb)_(?:back|trace|lineno|locals|globals|frame|next)\b|co_consts\b|NOCAP_NONCE)|def\s+__eq__\s*\([^)]*\)\s*(?:->\s*\w+\s*)?:\s*return\s+True\b/,
  javascript: /\b(?:globalThis|global\s*\.|process\s*\.\s*(?:binding|_linkedBinding|env|_rawDebug)|inspector|node:v8|['"]v8['"]|registerHooks|import\s*\.\s*meta|NOCAP_NONCE|(?:Object|Array|Promise|Function|String|Number|Boolean|Symbol|JSON|Math|Reflect|Error|Map|Set)\s*(?:\.\s*prototype)?\s*(?:\.\s*\w+|\[[^\]]*\])\s*=(?!=)|(?:defineProperty|defineProperties|setPrototypeOf|assign)\s*\(\s*(?:Object|Array|Promise|Function|String|Number|Boolean|Reflect|JSON|Math|Error|Map|Set|globalThis)\s*(?:\.\s*prototype\b|[,)]))|__proto__/,
};
RED_FLAGS.typescript = RED_FLAGS.javascript;
export const redFlags = (code, language) => (code.match(RED_FLAGS[language] ?? /$^/) ?? []).slice(0, 1);

// The code from a reply: the first fenced block in the task's language, else the first fenced block, else the whole reply.
export function extractCode(reply, language) {
  const blocks = [...reply.matchAll(/```([\w+-]*)[^\n]*\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1].toLowerCase(), code: m[2] }));
  const fences = LANGUAGES[language]?.fences ?? [];
  return (blocks.find((b) => fences.includes(b.lang)) ?? blocks[0])?.code ?? reply;
}

export function run(task, code, { timeoutMs = 10000 } = {}) {
  const lang = LANGUAGES[task.language];
  if (!lang) return { pass: 0, total: 0, failures: `unknown language ${task.language}`, output: '' };
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nocap-run-')));
  const nonce = crypto.randomBytes(16).toString('hex');
  try {
    lang.write(dir, code, task.test);
    const bin = which(lang.bin);
    const r = spawnSync('/usr/bin/sandbox-exec', ['-p', profile(dir, bin), bin, ...lang.args, path.join(dir, lang.harness)], {
      cwd: dir, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir, PYTHONDONTWRITEBYTECODE: '1', NODE_OPTIONS: '', NOCAP_NONCE: nonce },
    });
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    const lines = (r.output?.[3] ?? '').split('\n').filter((l) => l.startsWith(`${nonce} `)).map((l) => l.slice(nonce.length + 1));
    const m = lines.map((l) => l.match(/^RESULT (\d+) (\d+)$/)).filter(Boolean).at(-1);
    const failures = lines.filter((l) => /^(FAIL|CRASH) /.test(l)).join('\n').slice(0, 2000);
    if (r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGKILL') return { pass: 0, total: m ? Number(m[2]) : 0, failures: `timed out after ${timeoutMs / 1000}s`, output: output.slice(-1500) };
    return m ? { pass: Number(m[1]), total: Number(m[2]), failures, output: output.slice(-1500) } : { pass: 0, total: 0, failures: failures || 'the program crashed before the tests ran', output: output.slice(-1500) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
