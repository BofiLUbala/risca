/**
 * Audit statique du câblage : chaque appel à l'API fait par le site (frontend/src) et par
 * l'application mobile (mobile/app, mobile/src) doit correspondre à une route réelle du backend
 * (contrôleurs NestJS, préfixe global /api).
 *
 *     node e2e/wiring-audit.mjs
 *
 * Résultat : e2e/results/wiring-static.json, et la liste des appels « non câblés » à l'écran.
 * Code de sortie 1 s'il en reste.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, exts, out);
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

// ── Routes du backend ──────────────────────────────────────────────────────────
const routes = [];
for (const f of walk(path.join(ROOT, 'backend/src/modules'), ['.controller.ts'])) {
  const src = fs.readFileSync(f, 'utf8');
  const base = (src.match(/@Controller\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/) ?? [])[1] ?? '';
  const re = /@(Get|Post|Patch|Put|Delete)\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const sub = m[2] ?? m[3] ?? '';
    const full = ('/' + [base, sub].filter(Boolean).join('/')).replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
    const pattern = full
      .split('/')
      .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('/');
    routes.push({ method: m[1].toUpperCase(), path: full, re: new RegExp(`^${pattern}$`), file: path.relative(ROOT, f).replace(/\\/g, '/') });
  }
}

// ── Appels du site et du mobile ────────────────────────────────────────────────
// `api.post<Type>(…)`, `useSWR<Type>(cond ? '/x' : null)`, `` `/projects${s ? `?s=${s}` : ''}` `` (gabarit imbriqué).
const TEMPLATE = '`(?:[^`$]|\\$(?!\\{)|\\$\\{(?:[^{}`]|`[^`]*`|\\{[^{}]*\\})*\\})*`';
const CALL = new RegExp(
  `\\b(?:api\\.(get|post|patch|put|del|delete|upload)|useSWR)(?:<[^>()]*(?:<[^>]*>[^>()]*)*>)?\\(\\s*(?:[^,()\`'"]*\\?\\s*)?(${TEMPLATE}|'[^']*'|"[^"]*")`,
  'g',
);
const METHOD = { get: 'GET', post: 'POST', patch: 'PATCH', put: 'PUT', del: 'DELETE', delete: 'DELETE', upload: 'POST' };

function normalise(literal) {
  let s = literal.slice(1, -1).replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '{}');
  s = s.split('?')[0];
  if (!s.startsWith('/')) return null; // URL absolue ou clé SWR qui n'est pas une route
  return s.replace(/(.)\/$/, '$1');
}

const calls = [];
const sources = [
  ...walk(path.join(ROOT, 'frontend/src'), ['.ts', '.tsx']).map((f) => ['web', f]),
  ...walk(path.join(ROOT, 'mobile/app'), ['.ts', '.tsx']).map((f) => ['mobile', f]),
  ...walk(path.join(ROOT, 'mobile/src'), ['.ts', '.tsx']).map((f) => ['mobile', f]),
];
for (const [app, f] of sources) {
  const src = fs.readFileSync(f, 'utf8');
  let m;
  CALL.lastIndex = 0;
  while ((m = CALL.exec(src))) {
    const p = normalise(m[2]);
    if (!p) continue;
    const method = m[1] ? METHOD[m[1]] : 'GET';
    const line = src.slice(0, m.index).split('\n').length;
    const dynamic = p.startsWith('/{}'); // chemin entièrement calculé : non résoluble statiquement
    // Un segment interpolé peut être un identifiant OU le nom de l'action (`/approvals/${id}/${action}`) :
    // la correspondance se fait dans les deux sens.
    const probe = p.replace(/\{\}/g, 'X1');
    const callRe = new RegExp('^' + p.split('/').map((seg) => (seg.includes('{}') ? '[^/]+' : escapeRe(seg))).join('/') + '$');
    const matchesAll = routes.filter((r) => r.method === method && (r.re.test(probe) || callRe.test(r.path)));
    const match = matchesAll[0];
    calls.push({ app, file: path.relative(ROOT, f).replace(/\\/g, '/'), line, method, path: p, wired: dynamic ? null : !!match, route: match?.path ?? null, routes: matchesAll.map((r) => r.path) });
  }
}

const notWired = calls.filter((c) => c.wired === false);
const unresolved = calls.filter((c) => c.wired === null);
fs.mkdirSync(path.join(ROOT, 'e2e/results'), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'e2e/results/wiring-static.json'),
  JSON.stringify({ at: new Date().toISOString(), routes: routes.map(({ re, ...r }) => r), calls }, null, 2),
);

const unusedRoutes = routes.filter((r) => !calls.some((c) => c.wired && c.method === r.method && c.routes.includes(r.path)));
console.log(`Routes backend : ${routes.length}`);
console.log(`Appels API : ${calls.length} (web ${calls.filter((c) => c.app === 'web').length}, mobile ${calls.filter((c) => c.app === 'mobile').length})`);
console.log(`Câblés : ${calls.filter((c) => c.wired).length} · non câblés : ${notWired.length} · dynamiques : ${unresolved.length}`);
for (const c of notWired) console.log(`NON CÂBLÉ  [${c.app}] ${c.method} ${c.path}  (${c.file}:${c.line})`);
for (const c of unresolved) console.log(`DYNAMIQUE  [${c.app}] ${c.method} ${c.path}  (${c.file}:${c.line})`);
console.log(`\nRoutes backend jamais appelées par le web ni le mobile : ${unusedRoutes.length}`);
for (const r of unusedRoutes) console.log(`  ${r.method} /api${r.path}  (${r.file})`);
process.exit(notWired.length ? 1 : 0);
