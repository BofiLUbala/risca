import { test, expect, Browser, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { API, PASSWORD } from './support';

/**
 * Actions faites à la main dans le site, par de vrais clics, rôle par rôle, puis vérifiées
 * côté données et côté destinataire : modifier un dossier enfant (direct et par proposition),
 * changer son statut, modifier une fiche d’orphelinat (proposition validée par le chef régional),
 * créer un modèle de dossier pour un pays et y ajouter une section.
 *
 * Prérequis : API et site locaux, base remplie par `npm run seed`. Ne jamais lancer en production.
 *     npx playwright test --project=dashboards-live actions-ui
 */

const SHOTS = path.join(__dirname, '..', 'screenshots', 'actions-ui');
const ACC = {
  admin: 'admin@risac.org',
  regional: 'regional.nordkivu@risac.org',
  ambassador: 'ambassadeur1@risac.org',
  director: 'chef.espoir@risac.org',
} as const;
type K = keyof typeof ACC;
const tok = {} as Record<K, string>;

async function login(email: string) {
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!r.ok) throw new Error(`connexion ${email} : ${r.status}`);
  return (await r.json()) as { accessToken: string; refreshToken: string };
}
async function call(k: K, method: string, p: string, body?: unknown) {
  const r = await fetch(`${API}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok[k]}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (r.status >= 300) throw new Error(`${k} ${method} ${p} → ${r.status} ${text.slice(0, 200)}`);
  return data;
}
const errorsOf = new Map<Page, string[]>();
async function as(browser: Browser, k: K): Promise<Page> {
  const s = await login(ACC[k]);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'fr-FR' });
  await ctx.addInitScript(([a, r]) => {
    localStorage.setItem('risac_access', a);
    localStorage.setItem('risac_refresh', r);
    localStorage.setItem('risac_lang', 'fr');
  }, [s.accessToken, s.refreshToken]);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  errorsOf.set(page, errors);
  return page;
}
async function shot(page: Page, name: string) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

test.describe.configure({ mode: 'serial' });

test('actions faites à la main : dossier, statut, fiche, modèle', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  if (!/localhost|127\.0\.0\.1/.test(API)) throw new Error('Réservé à une API locale');
  for (const k of Object.keys(ACC) as K[]) tok[k] = (await login(ACC[k])).accessToken;
  // Base locale : l’écran « Activez les notifications » de l’espace connecté est levé pour ces comptes.
  for (const k of Object.keys(ACC) as K[]) {
    const me = await call(k, 'GET', '/auth/me');
    await call('admin', 'PATCH', `/users/${me.id}/push-exempt`, { exempt: true });
  }

  const children = await call('director', 'GET', '/children?take=20');
  const child = (children.items ?? children).find((c: any) => c.status === 'ACTIVE');
  expect(child, 'un enfant actif de la structure Espoir').toBeTruthy();

  // 1. Le chef régional modifie directement le dossier.
  const regional = await as(browser, 'regional');
  await regional.goto(`/enfants/${child.id}`);
  await regional.getByRole('button', { name: 'Modifier', exact: true }).click();
  const story = `Histoire mise à jour par le chef régional (${Date.now()}).`;
  await regional.locator('#edit-story').fill(story);
  await regional.locator('#edit-note').fill('Correction (simulation)');
  await regional.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(regional.getByText('Dossier mis à jour.')).toBeVisible();
  await shot(regional, '1-chef-regional-modifie-dossier');
  expect((await call('admin', 'GET', `/children/${child.id}`)).publicStory).toBe(story);

  // 2. La directrice propose une modification : l’ambassadeur la reçoit à valider.
  const queueBefore = (await call('ambassador', 'GET', '/approvals/queue')).length;
  const director = await as(browser, 'director');
  await director.goto(`/enfants/${child.id}`);
  await director.getByRole('button', { name: 'Modifier', exact: true }).click();
  await director.locator('#edit-reason').fill(`Motif précisé par la directrice (${Date.now()}).`);
  await director.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(director.getByText('Modification proposée : l’ambassadeur assigné doit la valider.')).toBeVisible();
  await shot(director, '2-directrice-propose-modification');
  await expect.poll(async () => (await call('ambassador', 'GET', '/approvals/queue')).length).toBe(queueBefore + 1);

  // 3. Le chef régional change le statut : la directrice est prévenue.
  const unreadBefore = (await call('director', 'GET', '/notifications/count')).unread;
  await regional.goto(`/enfants/${child.id}`);
  await regional.getByRole('button', { name: 'Changer le statut' }).click();
  await regional.locator('#child-status').selectOption('REUNIFIED');
  await regional.locator('#child-status-reason').fill('Famille retrouvée (simulation)');
  await regional.getByRole('button', { name: 'Enregistrer le statut' }).click();
  await expect.poll(async () => (await call('admin', 'GET', `/children/${child.id}`)).status).toBe('REUNIFIED');
  await shot(regional, '3-chef-regional-change-statut');
  await expect.poll(async () => (await call('director', 'GET', '/notifications/count')).unread).toBeGreaterThan(unreadBefore);
  const statusNotif = (await call('director', 'GET', '/notifications')).find((n: any) => n.title === 'Statut d’un enfant modifié');
  expect(statusNotif, 'notification de changement de statut pour la directrice').toBeTruthy();

  // 4. La directrice propose une modification de sa fiche ; le chef régional valide ; la fiche change.
  const me = await call('director', 'GET', '/auth/me');
  const orphanageId = me.orphanageId ?? me.orphanage?.id;
  await director.goto(`/orphelinats/${orphanageId}`);
  await director.getByRole('button', { name: 'Modifier la fiche' }).click();
  const needs = `Matelas et moustiquaires (${Date.now()})`;
  await director.locator('#orph-needs').fill(needs);
  await director.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(director.getByText('Modification proposée : le chef régional doit la valider.')).toBeVisible();
  await shot(director, '4-directrice-propose-fiche');
  const pending = (await call('regional', 'GET', '/approvals/queue')).find((q: any) => q.entityId === orphanageId);
  expect(pending, 'demande de modification de fiche dans la file du chef régional').toBeTruthy();
  await regional.goto(`/validations/${pending.id}`);
  await regional.getByRole('button', { name: 'Valider', exact: true }).click();
  await expect.poll(async () => (await call('admin', 'GET', `/orphanages/${orphanageId}`)).urgentNeeds).toBe(needs);
  await shot(regional, '4-chef-regional-valide-fiche');

  // 5. Le Super Admin crée le modèle de dossier d’un pays qui n’en a pas, puis une section.
  const countries = await call('admin', 'GET', '/geo/countries');
  let target: any = null;
  for (const c of countries) {
    const r = await fetch(`${API}/templates/country/${c.id}`, { headers: { Authorization: `Bearer ${tok.admin}` } });
    if (r.status === 404) {
      target = c;
      break;
    }
  }
  expect(target, 'un pays sans modèle').toBeTruthy();
  const admin = await as(browser, 'admin');
  await admin.goto('/modeles-dossier');
  await admin.locator('#country').click();
  await admin.getByRole('textbox', { name: 'Rechercher un pays' }).fill(target.nameFr);
  await admin.getByRole('option', { name: new RegExp(target.nameFr) }).first().click();
  await admin.getByRole('button', { name: 'Créer le modèle' }).click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Valider' }).click();
  await admin.getByRole('button', { name: 'Ajouter une section' }).click();
  await admin.getByRole('dialog').locator('input').fill('Situation familiale');
  await admin.getByRole('dialog').getByRole('button', { name: 'Valider' }).click();
  await expect(admin.getByText('Situation familiale').first()).toBeVisible();
  await shot(admin, '5-super-admin-cree-modele');
  const tpl = await call('admin', 'GET', `/templates/country/${target.id}`);
  expect(tpl.sections.map((s: any) => s.labelFr)).toContain('Situation familiale');

  for (const p of [regional, director, admin]) expect(errorsOf.get(p), 'exceptions JavaScript').toEqual([]);
});
