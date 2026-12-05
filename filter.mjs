// Finds training text that is too close to a bench task. Reads every <split>/questions.json here on the Mac (sealed
// splits included); task text is only compared, never printed or written out: callers report counts only.
import fs from 'node:fs';
import path from 'node:path';

const EXAM = process.env.NOCAP_DIR ?? path.dirname(new URL(import.meta.url).pathname);
const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []);

// Overlap = the share of a text's 6-word runs that also appear in an exam task.
const words = (t) => t.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
function shingles(t, n = 6) {
  const w = words(t);
  const out = new Set();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
}
const EXAMS = Object.fromEntries((fs.existsSync(EXAM) ? fs.readdirSync(EXAM, { withFileTypes: true }) : []).filter((d) => d.isDirectory())
  .map((d) => [d.name, readJson(path.join(EXAM, d.name, 'questions.json'))]));
const examSets = Object.fromEntries(Object.entries(EXAMS).map(([k, qs]) => [k, qs.map((q) => ({ title: new Set(words(q.title ?? '')), text: shingles(`${q.prompt ?? ''} ${q.about ?? ''} ${q.reference ?? ''}`) }))]));

export function closeTo(title, text) {
  const t = new Set(words(title));
  const s = shingles(text);
  for (const [name, list] of Object.entries(examSets)) {
    for (const q of list) {
      const titleSame = [...t].filter((w) => q.title.has(w)).length / Math.max(1, new Set([...t, ...q.title]).size);
      const textSame = s.size ? [...s].filter((x) => q.text.has(x)).length / s.size : 0;
      if (titleSame >= 0.6 || textSame >= 0.15) return name;
    }
  }
  return null;
}
