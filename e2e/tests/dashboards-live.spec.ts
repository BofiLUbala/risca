import { test, expect, Browser, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { API, PASSWORD } from './support';

/**
 * Simulation en temps réel des 12 tableaux de bord.
 *
 * Les 12 tableaux de bord sont ouverts en même temps, chacun dans son navigateur et avec son compte.
 * Une suite de cas fait circuler les données d'un rôle à l'autre (dossier créé, soumis, validé, don,
 * décaissement, signalement, modération, ticket, séance psychologique, invitation, gel de compte…).
 * Après chaque cas, pour chaque tableau de bord concerné, on vérifie :
 *   - api : le chiffre renvoyé par GET /dashboard pour ce rôle a bougé (donnée transmise) ;
 *   - ui  : le chiffre affiché à l'écran a bougé SANS recharger la page (« direct »), ou seulement
 *           après rechargement (« rechargement »), ou pas du tout (« absent »).
 *
 * Prérequis : API locale sur une base fraîchement remplie par `npm run seed` (backend/), site local
 * (port 3100). Ne jamais lancer contre la production : la simulation crée des données.
 *     npx playwright test --project=dashboards-live
 */

const WEB_RESULTS = path.join(__dirname, '..', 'results');
const SHOTS = path.join(__dirname, '..', 'screenshots', 'dashboards-live');

type Key =
  | 'admin' | 'finance' | 'moderator' | 'auditor' | 'national' | 'regional'
  | 'ambassador' | 'agent' | 'director' | 'staff' | 'donor' | 'partner';

const ACCOUNTS: Record<Key, { email: string; role: string }> = {
  admin: { email: 'admin@risac.org', role: 'SUPER_ADMIN' },
  finance: { email: 'finance@risac.org', role: 'ADMIN_FINANCE' },
  moderator: { email: 'moderation@risac.org', role: 'MODERATOR' },
  auditor: { email: 'hcetde@risac.org', role: 'ETHICS_AUDITOR' },
  national: { email: 'national.cd@risac.org', role: 'NATIONAL_MANAGER' },
  regional: { email: 'regional.nordkivu@risac.org', role: 'REGIONAL_MANAGER' },
  ambassador: { email: 'ambassadeur1@risac.org', role: 'AMBASSADOR' },
  agent: { email: 'agent.terrain@risac.org', role: 'FIELD_AGENT' },
  director: { email: 'chef.espoir@risac.org', role: 'ORPHANAGE_DIRECTOR' },
  staff: { email: 'psychologue.espoir@risac.org', role: 'ORPHANAGE_STAFF' },
  donor: { email: 'bailleur1@example.org', role: 'DONOR' },
  partner: { email: 'partenaire@example.org', role: 'PARTNER' },
};
const KEYS = Object.keys(ACCOUNTS) as Key[];

/** Ce qu'un cas doit faire bouger : rôle, champ de GET /dashboard, libellé affiché (null : pas de chiffre à l'écran). */
interface Expect {
  key: Key;
  field: string;
  label: string | null;
}
interface Row {
  step: string;
  actor: string;
  role: string;
  field: string;
  label: string | null;
  apiBefore: unknown;
  apiAfter: unknown;
  api: 'transmis' | 'NON transmis';
  uiBefore: string | null;
  uiAfter: string | null;
  ui: 'direct' | 'rechargement' | 'absent' | 'sans chiffre';
}

const tokens = {} as Record<Key, string>;
const me = {} as Record<Key, any>;
const pages = {} as Record<Key, Page>;
const rows: Row[] = [];

async function login(email: string) {
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!r.ok) throw new Error(`connexion ${email} : ${r.status}`);
  return (await r.json()) as { accessToken: string; refreshToken: string };
}

async function call(key: Key, method: string, p: string, body?: unknown) {
  const r = await fetch(`${API}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[key]}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* texte */
  }
  if (r.status >= 300) throw new Error(`${key} ${method} ${p} → ${r.status} ${text.slice(0, 200)}`);
  return data;
}

const get = (o: any, f: string) => f.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);

/** Chiffre affiché à côté d'un libellé (tuile Stat ou ligne de compteur). */
async function readLabel(page: Page, label: string): Promise<string | null> {
  return page.evaluate((lbl) => {
    const all = Array.from(document.querySelectorAll('main p, main span, main dt, main div'));
    const hit = all.find((e) => e.childElementCount === 0 && e.textContent?.trim() === lbl);
    if (!hit) return null;
    let box: Element | null = hit.parentElement;
    for (let i = 0; i < 3 && box; i++) {
      const txt = (box as HTMLElement).innerText.replace(lbl, ' ');
      const m = txt.match(/-?[\d][\d\s  .,]*(?:\s?(?:\$|US\$|USD|€))?/);
      if (m) return m[0].replace(/[\s  ]+/g, ' ').trim();
      box = box.parentElement;
    }
    return null;
  }, label);
}

async function openBoard(browser: Browser, key: Key) {
  const s = await login(ACCOUNTS[key].email);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'fr-FR' });
  await ctx.addInitScript(([a, r]) => {
    try {
      localStorage.setItem('risac_access', a);
      localStorage.setItem('risac_refresh', r);
      localStorage.setItem('risac_lang', 'fr');
    } catch {
      /* stockage indisponible */
    }
  }, [s.accessToken, s.refreshToken]);
  const page = await ctx.newPage();
  await page.goto('/tableau-de-bord', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Bonjour', { exact: false }).first()).toBeVisible({ timeout: 120_000 });
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
  pages[key] = page;
}

async function snapshot(): Promise<Record<Key, any>> {
  const out = {} as Record<Key, any>;
  await Promise.all(KEYS.map(async (k) => (out[k] = await call(k, 'GET', '/dashboard'))));
  return out;
}

/** Joue un cas et vérifie chaque tableau de bord attendu, API puis écran. */
async function scenario(step: string, actor: Key, run: () => Promise<unknown>, expects: Expect[]) {
  const before = await snapshot();
  const uiBefore = new Map<string, string | null>();
  for (const e of expects) if (e.label) uiBefore.set(`${e.key}|${e.label}`, await readLabel(pages[e.key], e.label));

  await run();

  // L'API d'abord : la donnée est-elle arrivée dans le tableau de bord du rôle ?
  let after = await snapshot();
  for (let i = 0; i < 5 && expects.some((e) => JSON.stringify(get(after[e.key], e.field)) === JSON.stringify(get(before[e.key], e.field))); i++) {
    await new Promise((r) => setTimeout(r, 500));
    after = await snapshot();
  }

  // Puis l'écran, sans recharger : le signal temps réel doit suffire.
  const pending = new Set(expects.filter((e) => e.label).map((e) => `${e.key}|${e.label}`));
  const uiAfter = new Map<string, string | null>();
  const deadline = Date.now() + 10_000;
  while (pending.size && Date.now() < deadline) {
    for (const id of [...pending]) {
      const [key, label] = id.split('|') as [Key, string];
      const v = await readLabel(pages[key], label);
      uiAfter.set(id, v);
      if (v !== uiBefore.get(id)) pending.delete(id);
    }
    if (pending.size) await new Promise((r) => setTimeout(r, 500));
  }
  const live = new Set(expects.filter((e) => e.label && !pending.has(`${e.key}|${e.label}`)).map((e) => `${e.key}|${e.label}`));
  // Ce qui n'a pas bougé en direct : on recharge pour distinguer « pas en direct » de « jamais affiché ».
  const reloaded = new Map<string, string | null>();
  for (const key of new Set([...pending].map((id) => id.split('|')[0] as Key))) {
    await pages[key].reload({ waitUntil: 'domcontentloaded' });
    await expect(pages[key].getByText('Bonjour', { exact: false }).first()).toBeVisible({ timeout: 60_000 });
    await pages[key].waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
    for (const id of [...pending].filter((x) => x.startsWith(`${key}|`))) reloaded.set(id, await readLabel(pages[key], id.split('|')[1]));
  }

  for (const e of expects) {
    const id = `${e.key}|${e.label}`;
    const apiBefore = get(before[e.key], e.field);
    const apiAfter = get(after[e.key], e.field);
    const moved = JSON.stringify(apiBefore) !== JSON.stringify(apiAfter);
    let ui: Row['ui'] = 'sans chiffre';
    let shown: string | null = null;
    if (e.label) {
      if (live.has(id)) {
        ui = 'direct';
        shown = uiAfter.get(id) ?? null;
      } else {
        shown = reloaded.get(id) ?? null;
        ui = shown !== uiBefore.get(id) ? 'rechargement' : 'absent';
      }
    }
    const row: Row = {
      step,
      actor: ACCOUNTS[actor].role,
      role: ACCOUNTS[e.key].role,
      field: e.field,
      label: e.label,
      apiBefore: Array.isArray(apiBefore) ? `[${apiBefore.length}]` : apiBefore,
      apiAfter: Array.isArray(apiAfter) ? `[${apiAfter.length}]` : apiAfter,
      api: moved ? 'transmis' : 'NON transmis',
      uiBefore: e.label ? uiBefore.get(id) ?? null : null,
      uiAfter: shown,
      ui,
    };
    rows.push(row);
    console.log(
      `${row.api === 'transmis' && (row.ui === 'direct' || row.ui === 'sans chiffre') ? 'OK  ' : 'ÉCART'} ${step} → ${row.role} · ${e.label ?? e.field} : api ${row.apiBefore} → ${row.apiAfter} (${row.api}) · écran ${row.uiBefore} → ${row.uiAfter} (${row.ui})`,
    );
  }
}

test.describe.configure({ mode: 'serial' });

test('12 tableaux de bord ouverts : les données circulent et s’affichent en direct', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  if (!/localhost|127\.0\.0\.1/.test(API)) throw new Error('Simulation réservée à une API locale');

  for (const k of KEYS) {
    tokens[k] = (await login(ACCOUNTS[k].email)).accessToken;
    me[k] = await call(k, 'GET', '/auth/me');
  }
  // Base locale : la page « Activez les notifications » est levée pour les comptes de test.
  for (const k of KEYS) await call('admin', 'PATCH', `/users/${me[k].id}/push-exempt`, { exempt: true });

  // Les 12 tableaux de bord ouverts en même temps.
  for (const k of KEYS) await openBoard(browser, k);

  const orphanages = await call('admin', 'GET', '/orphanages');
  const espoir = (orphanages.items ?? orphanages).find((o: any) => o.slug === 'orphelinat-espoir-goma');
  const ctx: Record<string, any> = {};

  await scenario('1. L’agent de terrain enregistre un enfant', 'agent', async () => {
    const r = await call('agent', 'POST', '/children', {
      orphanageId: espoir.id,
      firstName: 'Baraka',
      lastName: 'Simulation',
      sex: 'M',
      birthDate: '2016-08-14',
      admissionReason: 'Recueilli après déplacement (simulation)',
      publicStory: 'Dossier créé par la simulation des tableaux de bord.',
      dossierData: {
        statut_pere: 'Decede', statut_mere: 'Inconnue', categorie: 'Orphelin de guerre', date_admission: '2026-11-01',
        motif: 'Recueilli apres deplacement', acte_naissance: 'uploads/acte.pdf', certificat_vulnerabilite: 'uploads/certificat.pdf', decision_juge: 'uploads/jugement.pdf',
      },
    });
    ctx.child = r.child;
  }, [
    { key: 'agent', field: 'childrenRecorded', label: 'Enfants recenses' },
    { key: 'director', field: 'children.total', label: 'Enfants accueillis' },
    { key: 'director', field: 'children.draft', label: 'Dossiers à finaliser' },
    { key: 'regional', field: 'region.children', label: 'Enfants' },
    { key: 'national', field: 'country.children', label: 'Enfants suivis' },
    { key: 'admin', field: 'children.total', label: 'Enfants suivis' },
    { key: 'auditor', field: 'auditTrail.total', label: 'Entrées d’audit' },
  ]);

  await scenario('2. L’agent soumet le dossier', 'agent', () => call('agent', 'POST', `/children/${ctx.child.id}/submit`), [
    { key: 'agent', field: 'pendingValidation', label: 'En attente de validation' },
    { key: 'ambassador', field: 'validationQueue', label: 'À valider' },
    { key: 'director', field: 'children.inValidation', label: null },
    { key: 'regional', field: 'dossiers.inValidation', label: 'En validation' },
  ]);

  const req = async () => (await call('admin', 'GET', `/approvals/for?kind=CHILD_DOSSIER&entityId=${ctx.child.id}`)).find((r: any) => r.status === 'PENDING');
  await scenario('3. L’ambassadeur valide l’étape 1', 'ambassador', async () => call('ambassador', 'POST', `/approvals/${(await req()).id}/approve`, { comment: 'Conforme' }), [
    { key: 'ambassador', field: 'validationQueue', label: 'À valider' },
    { key: 'regional', field: 'validationQueue', label: 'À valider' },
  ]);

  await scenario('4. Le chef régional valide : dossier actif', 'regional', async () => call('regional', 'POST', `/approvals/${(await req()).id}/approve`, { comment: 'Validé' }), [
    { key: 'regional', field: 'validationQueue', label: 'À valider' },
    { key: 'regional', field: 'dossiers.active', label: 'Actifs' },
    { key: 'ambassador', field: 'myChildren', label: 'Mes enfants' },
    { key: 'agent', field: 'pendingValidation', label: 'En attente de validation' },
    // Le personnel compte les enfants au dossier actif : le nouvel enfant y entre à la validation.
    { key: 'staff', field: 'children', label: 'Enfants de la structure' },
  ]);

  await scenario('5. Un bailleur donne 250 USD pour l’enfant', 'donor', async () => {
    const d = await call('donor', 'POST', '/payments/donations', { kind: 'ONE_OFF', amount: 250, currency: 'USD', childId: ctx.child.id, provider: 'FLUTTERWAVE' });
    await call('donor', 'POST', '/payments/webhook', { reference: (d.donation ?? d).reference, status: 'SUCCESS', providerRef: `SIM-${Date.now()}` });
  }, [
    { key: 'donor', field: 'impact.totalDonatedUsd', label: 'Total donné' },
    { key: 'donor', field: 'impact.childrenSupported', label: 'Enfants soutenus' },
    { key: 'admin', field: 'money.totalDonated', label: 'Fonds collectés' },
    { key: 'finance', field: 'money.totalDonated', label: null },
    { key: 'auditor', field: 'money.donationCount', label: null },
    { key: 'ambassador', field: 'fundsRaised', label: 'Fonds levés' },
    { key: 'national', field: 'funds.received', label: 'Fonds reçus' },
    { key: 'director', field: 'balance.balance', label: 'Solde disponible' },
  ]);

  await scenario('6. Le partenaire contribue 500 USD', 'partner', async () => {
    const d = await call('partner', 'POST', '/payments/donations', { kind: 'ONE_OFF', amount: 500, currency: 'USD', childId: ctx.child.id, provider: 'STRIPE' });
    await call('partner', 'POST', '/payments/webhook', { reference: (d.donation ?? d).reference, status: 'SUCCESS', providerRef: `SIM-P-${Date.now()}` });
  }, [
    { key: 'partner', field: 'contribution.totalUsd', label: 'Contribution totale' },
    { key: 'admin', field: 'money.totalDonated', label: 'Fonds collectés' },
  ]);

  await scenario('7. La directrice demande un décaissement', 'director', async () => {
    ctx.disb = await call('director', 'POST', '/disbursements', { amount: 100, reason: 'Fournitures scolaires (simulation)', childId: ctx.child.id });
  }, [{ key: 'ambassador', field: 'disbursementsToConfirm', label: 'Décaissements à confirmer' }]);

  await scenario('8. L’ambassadeur confirme le besoin', 'ambassador', () => call('ambassador', 'POST', `/disbursements/${ctx.disb.id}/confirm`), [
    { key: 'ambassador', field: 'disbursementsToConfirm', label: 'Décaissements à confirmer' },
    { key: 'finance', field: 'disbursements.toApprove', label: 'À approuver' },
  ]);

  await scenario('9. L’Admin Finance paie', 'finance', () => call('finance', 'POST', `/disbursements/${ctx.disb.id}/pay`, { method: 'MOBILE_MONEY', ref: 'SIM-PAY' }), [
    { key: 'finance', field: 'disbursements.toApprove', label: 'À approuver' },
    { key: 'finance', field: 'disbursements.awaitingReceipts', label: 'Justificatifs attendus' },
    { key: 'director', field: 'disbursements.awaitingReceipts', label: 'Justificatifs attendus' },
    { key: 'director', field: 'balance.balance', label: 'Solde disponible' },
    { key: 'national', field: 'funds.disbursed', label: 'Fonds décaissés' },
  ]);

  await scenario('10. L’ambassadeur publie dans le fil', 'ambassador', async () => {
    ctx.post = await call('ambassador', 'POST', '/posts', { content: 'Visite de l’orphelinat Espoir : tout va bien (simulation).' });
  }, [
    { key: 'ambassador', field: 'publications.count', label: null },
    { key: 'admin', field: 'posts', label: null },
  ]);

  await scenario('11. Un bailleur signale la publication (grave)', 'donor', () =>
    call('donor', 'POST', '/moderation/reports', { targetType: 'POST', targetId: ctx.post.id, reason: 'Photo d’un enfant reconnaissable', severity: 'SERIOUS' }), [
    { key: 'moderator', field: 'queues.openReports', label: 'Signalements ouverts' },
    { key: 'moderator', field: 'queues.seriousReports', label: 'Signalements graves' },
    { key: 'auditor', field: 'governance.seriousReports', label: 'Signalements graves' },
    { key: 'admin', field: 'queues.openReports', label: null },
  ]);

  await scenario('12. Le modérateur masque la publication', 'moderator', () => call('moderator', 'POST', `/posts/${ctx.post.id}/hide`, { reason: 'Photo à flouter' }), [
    { key: 'moderator', field: 'moderated.hiddenPosts', label: 'Contenus masques' },
  ]);

  await scenario('13. La psychologue ouvre un ticket de support', 'staff', () =>
    call('staff', 'POST', '/moderation/tickets', { category: 'ACTIVATION', subject: 'Accès au volet psychologique', body: 'Je ne vois pas un dossier (simulation).' }), [
    { key: 'moderator', field: 'queues.openTickets', label: 'Tickets ouverts' },
    { key: 'admin', field: 'queues.openTickets', label: null },
  ]);

  await scenario('14. La psychologue saisit une évaluation initiale', 'staff', async () => {
    const list = await call('staff', 'GET', '/children?take=20');
    const target = (list.items ?? list).find((c: any) => c.status === 'ACTIVE');
    await call('staff', 'POST', `/children/${target.id}/psycho`, { isInitialAssessment: true, evaluation: 'Évaluation initiale (simulation)', notes: 'RAS' });
  }, [
    { key: 'staff', field: 'sessions', label: 'Seances realisees' },
    { key: 'staff', field: 'childrenWithoutInitialAssessment', label: 'Sans evaluation initiale' },
  ]);

  await scenario('15. Le Super Admin invite un compte', 'admin', async () => {
    const cd = (await call('admin', 'GET', '/geo/countries')).find((c: any) => c.iso2 === 'CD');
    ctx.invited = await call('admin', 'POST', '/auth/invite', { email: `simulation.${Date.now()}@risac.org`, firstName: 'Compte', lastName: 'Simulation', role: 'DONOR', countryId: cd.id });
  }, [
    { key: 'admin', field: 'users.total', label: 'Utilisateurs' },
    { key: 'admin', field: 'users.invited', label: null },
  ]);

  await scenario('16. Le Super Admin gèle ce compte', 'admin', () => call('admin', 'POST', `/users/${ctx.invited.id}/freeze`, { reason: 'Contrôle (simulation)' }), [
    { key: 'auditor', field: 'governance.frozenUsers', label: 'Comptes geles' },
  ]);

  await scenario('17. Le bailleur parraine l’enfant (30 USD/mois)', 'donor', () =>
    call('donor', 'POST', '/payments/sponsorships', { childId: ctx.child.id, monthlyAmount: 30, currency: 'USD', provider: 'STRIPE' }), [
    { key: 'donor', field: 'monthlyCommitment', label: 'Engagement mensuel' },
    { key: 'ambassador', field: 'sponsoredChildren', label: null },
  ]);

  await scenario('18. La directrice demande un transfert', 'director', async () => {
    const tumaini = (orphanages.items ?? orphanages).find((o: any) => o.slug === 'centre-tumaini-beni');
    await call('director', 'POST', `/children/${ctx.child.id}/transfer`, { toOrphanageId: tumaini.id, reason: 'Rapprochement familial (simulation)' });
  }, [
    { key: 'regional', field: 'pendingTransfers', label: null },
    { key: 'director', field: 'transfers', label: null },
  ]);

  for (const k of KEYS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    await pages[k].screenshot({ path: path.join(SHOTS, `${ACCOUNTS[k].role}.png`), fullPage: true });
  }

  fs.mkdirSync(WEB_RESULTS, { recursive: true });
  fs.writeFileSync(path.join(WEB_RESULTS, 'dashboards-live.json'), JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));

  const notTransmitted = rows.filter((r) => r.api !== 'transmis');
  const notLive = rows.filter((r) => r.ui === 'rechargement' || r.ui === 'absent');
  console.log(`\n${rows.length} vérifications · données non transmises : ${notTransmitted.length} · affichage pas en direct : ${notLive.length}`);
  expect.soft(notTransmitted.map((r) => `${r.step} → ${r.role} ${r.field}`), 'données non transmises').toEqual([]);
  expect.soft(notLive.map((r) => `${r.step} → ${r.role} ${r.label} (${r.ui})`), 'tableaux de bord pas à jour en direct').toEqual([]);
});
