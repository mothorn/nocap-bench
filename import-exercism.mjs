// Imports practice tasks for the agent track from Exercism's Python track (human-written, MIT-licensed), pinned to one
// commit. Nothing here writes a task: it picks exercises by a fixed rule, copies their files, and wraps each unittest
// method in a top-level test_ function so runner.mjs can grade it.
//   node import-exercism.mjs [count]
// Rule: active practice exercises of difficulty 2 to 5 with one solution, test and example file, whose tests import
// only unittest and the solution, and whose starting stub fails them (so no refactoring exercises), taken in the order of sha256('nocap-agent-v1:' + slug).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CANARY, validate } from './bench.mjs';
import { run } from './runner.mjs';

const COMMIT = 'de643bbdee80f51509500731515fc0e1e999c143';
const REPO = 'https://github.com/exercism/python';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const get = async (file) => {
  const res = await fetch(`https://raw.githubusercontent.com/exercism/python/${COMMIT}/${file}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${file}`);
  return res.text();
};

const HELPER = `

def _nocap_case(case, name):
    result = unittest.TestResult()
    case(name).run(result)
    problems = result.errors + result.failures + [(t, 'unexpected success') for t in result.unexpectedSuccesses]
    if problems:
        raise AssertionError(problems[0][1].strip().splitlines()[-1])
`;

// The solution runs as module `solution` in runner.mjs, so the import of the student's module is pointed there.
export function convertTests(source, stem) {
  const imports = [...source.matchAll(/^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map((m) => m[1] ?? m[2]);
  if (imports.some((m) => m !== 'unittest' && m !== stem)) return null;
  const body = source.replace(new RegExp(`^from\\s+${stem}\\s+import`, 'gm'), 'from solution import').replace(new RegExp(`^import\\s+${stem}\\b`, 'gm'), `import solution as ${stem}`);
  const wrappers = [];
  let cls = null;
  for (const line of body.split('\n')) {
    const c = line.match(/^class\s+(\w+)\s*\(\s*unittest\.TestCase\s*\)\s*:/);
    if (c) cls = c[1];
    else if (/^\S/.test(line)) cls = null;
    const m = cls && line.match(/^ {4}def\s+(test_\w+)\s*\(\s*self\s*\)/);
    if (m) wrappers.push(`\ndef test_${cls}__${m[1].slice(5)}():\n    _nocap_case(${cls}, ${JSON.stringify(m[1])})\n`);
  }
  return wrappers.length ? `${body.trimEnd()}\n${HELPER}${wrappers.join('')}` : null;
}

async function main(count = 10) {
  const config = JSON.parse(await get('config.json'));
  const order = (slug) => crypto.createHash('sha256').update(`nocap-agent-v1:${slug}`).digest('hex');
  const picks = config.exercises.practice.filter((e) => (e.status ?? 'active') === 'active' && e.difficulty >= 2 && e.difficulty <= 5)
    .sort((a, b) => order(a.slug).localeCompare(order(b.slug)));
  const tasks = [];
  for (const e of picks) {
    if (tasks.length >= count) break;
    const base = `exercises/practice/${e.slug}`;
    const meta = JSON.parse(await get(`${base}/.meta/config.json`));
    const { solution, test, example } = meta.files ?? {};
    if (solution?.length !== 1 || test?.length !== 1 || example?.length !== 1) { console.log(`skip ${e.slug}: not one file each`); continue; }
    const tests = convertTests(await get(`${base}/${test[0]}`), path.basename(solution[0], '.py'));
    if (!tests) { console.log(`skip ${e.slug}: tests import more than unittest and the solution`); continue; }
    const stub = await get(`${base}/${solution[0]}`), given = run({ language: 'python', test: tests }, stub);
    if (given.total > 0 && given.pass === given.total) { console.log(`skip ${e.slug}: the starting stub already passes`); continue; }
    const docs = await Promise.all(['introduction.md', 'instructions.md', 'instructions.append.md'].map((f) => get(`${base}/.docs/${f}`)));
    tasks.push({
      id: `exercism-python-${e.slug}`, canary: CANARY, track: 'agent', language: 'python', title: e.name, family: e.slug,
      author: `Exercism contributors (${[...(meta.authors ?? []), ...(meta.contributors ?? [])].join(', ')})`,
      checked_by: 'Exercism maintainers (their CI runs the example solution against these tests)',
      source: `${REPO}/tree/${COMMIT}/${base}`, license: 'MIT (exercism/python)', difficulty: e.difficulty, created: '2026-12-05',
      prompt: docs.filter(Boolean).map((d) => d.trim()).join('\n\n'),
      solution: solution[0], files: { [solution[0]]: stub }, test: tests, reference: await get(`${base}/${example[0]}`),
    });
    console.log(`took ${e.slug} (difficulty ${e.difficulty})`);
  }
  const file = path.join(HERE, 'practice', 'agent.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(tasks, null, 2)}\n`);
  // MIT asks for Exercism's notice to travel with copies of their exercises.
  fs.writeFileSync(path.join(HERE, 'practice', 'LICENSE-exercism'), await get('LICENSE'));
  const { problems } = validate(HERE, 'practice', 'agent.json');
  console.log(`wrote ${tasks.length} tasks to ${path.relative(process.cwd(), file)}, ${problems.length} problems`);
  for (const p of problems) console.log(`  ${p}`);
}

if (import.meta.main) main(Number(process.argv[2] ?? 10)).catch((e) => { console.error(e.message); process.exitCode = 1; });
