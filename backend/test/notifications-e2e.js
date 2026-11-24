/**
 * Simulation de bout en bout : données et notifications entre rôles.
 *
 * Pour chaque action qui transmet quelque chose à quelqu'un d'autre, on vérifie que :
 *   1. la donnée arrive chez le destinataire (tableau de bord / liste, API web et mobile : c'est la même API) ;
 *   2. une notification est enregistrée pour lui (GET /notifications) ;
 *   3. le compteur de la cloche monte (GET /notifications/count) ;
 *   4. l'événement temps réel `notification:new` arrive sur son socket (cloche en direct).
 *
 * À lancer UNIQUEMENT contre une API locale (base Docker locale, jeu de données `npm run seed`) démarrée
 * avec MAIL_ECHO_OTP=true. Pour vérifier le cas « structure qui a déjà des enfants sans ambassadeur »,
 * déplacer au préalable un enfant actif vers le centre Tumaini et désactiver son affectation (base locale).
 * Puis :
 *     API=http://localhost:4000/api node test/notifications-e2e.js
 * Les comptes et mots de passe sont ceux du jeu de données de test (prisma/seed.ts).
 */
const path = require('path');
const { api, login, check, section, results } = require('./e2e-flows');

let io;
try {
  io = require('socket.io-client').io;
} catch {
  io = require(path.join(__dirname, '../../frontend/node_modules/socket.io-client')).io;
}

const BASE = process.env.API || 'http://localhost:4000/api';
if (!/localhost|127\.0\.0\.1/.test(BASE)) {
  console.error('Refus : cette simulation crée des comptes et des données, elle ne tourne que sur une API locale.');
  process.exit(2);
}
const ORIGIN = BASE.replace(/\/api\/?$/, '');
const NEW_PWD = 'NouveauMotDePasse1!'; // mot de passe de test déjà utilisé par test/run-e2e-7.js

const rows = []; // rapport : rôle × flux
const T = {}; // jetons
const ME = {}; // utilisateurs
const live = {}; // événements temps réel reçus, par clé de compte
const sockets = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(key) {
  live[key] = { notifications: [], messages: [] };
  const s = io(`${ORIGIN}/ws`, { auth: { token: T[key] }, transports: ['websocket'], forceNew: true });
  s.on('notification:new', (n) => live[key].notifications.push(n));
  s.on('message:new', (m) => live[key].messages.push(m));
  sockets.push(s);
  return new Promise((resolve) => {
    s.on('connect', resolve);
    setTimeout(resolve, 4000);
  });
}

async function unread(key) {
  const r = await api('/notifications/count', { token: T[key] });
  return r.data?.unread ?? -1;
}

function record(role, flow, recipient, ok, detail) {
  check(`${role} · ${flow} → ${recipient}`, ok, detail);
  rows.push({ role, flow, recipient, ok, detail });
}

/** Notification enregistrée, comptée dans la cloche et reçue en direct depuis `since`. */
async function expectNotified(role, flow, key, match, { since, countBefore, data }) {
  await sleep(700); // l'émission temps réel part juste après la réponse
  const list = await api('/notifications', { token: T[key] });
  const found = (list.data ?? []).find((n) => new Date(n.createdAt) >= since && match(n));
  const count = await unread(key);
  const gotLive = live[key]?.notifications.some((n) => new Date(n.createdAt) >= since && match(n));
  const ok = !!found && count > countBefore && !!gotLive && (data === undefined || data.ok);
  const detail = [
    found ? `cloche : « ${found.title} »` : 'aucune notification',
    `compteur ${countBefore} → ${count}`,
    gotLive ? 'reçue en direct' : 'PAS reçue en direct',
    data ? data.detail : null,
  ]
    .filter(Boolean)
    .join(' · ');
  record(role, flow, key, ok, detail);
  return found;
}

async function step(role, flow, key, run, match, dataCheck) {
  const since = new Date(Date.now() - 1000);
  const countBefore = await unread(key);
  let out;
  try {
    out = await run();
  } catch (e) {
    record(role, flow, key, false, e.message);
    return null;
  }
  const data = dataCheck ? await dataCheck(out) : undefined;
  await expectNotified(role, flow, key, match, { since, countBefore, data });
  return out;
}

/** Notification déjà enregistrée pour `key` (destinataire secondaire d'un flux). */
async function alsoNotified(role, flow, key, match) {
  const n = ((await api('/notifications', { token: T[key] })).data ?? []).find(match);
  record(role, flow, key, !!n, n ? `cloche : « ${n.title} »` : 'absent');
}

function must(res, what) {
  if (res.status >= 300) throw new Error(`${what} : HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return res.data;
}

async function main() {
  section('Comptes de test : un par rôle (jeu de données local)');
  const accounts = {
    admin: 'admin@risac.org', // SUPER_ADMIN
    finance: 'finance@risac.org', // ADMIN_FINANCE
    moderator: 'moderation@risac.org', // MODERATOR
    auditor: 'hcetde@risac.org', // ETHICS_AUDITOR
    national: 'national.cd@risac.org', // NATIONAL_MANAGER
    regional: 'regional.nordkivu@risac.org', // REGIONAL_MANAGER
    ambassador: 'ambassadeur1@risac.org', // AMBASSADOR
    director: 'chef.espoir@risac.org', // ORPHANAGE_DIRECTOR
    staff: 'psychologue.espoir@risac.org', // ORPHANAGE_STAFF
    agent: 'agent.terrain@risac.org', // FIELD_AGENT
    donor: 'bailleur1@example.org', // DONOR
    partner: 'partenaire@example.org', // PARTNER
  };
  for (const [key, email] of Object.entries(accounts)) {
    T[key] = await login(email);
    ME[key] = (await api('/auth/me', { token: T[key] })).data;
    check(`Connexion ${key} (${ME[key]?.role})`, !!ME[key]?.id);
  }
  await Promise.all(Object.keys(accounts).map(connect));

  const countries = (await api('/geo/countries', { token: T.admin })).data;
  const cd = countries.find((c) => c.iso2 === 'CD');
  const provinces = (await api(`/geo/countries/${cd.id}/provinces`, { token: T.admin })).data;
  const nk = provinces.find((p) => p.id === ME.regional.provinceId) ?? provinces.find((p) => /Nord-Kivu/.test(p.nameFr ?? p.name));
  const orphanages = (await api('/orphanages', { token: T.admin })).data;
  const list = orphanages.items ?? orphanages;
  const tumaini = list.find((o) => o.slug === 'centre-tumaini-beni');

  // ───────────────────────── Invitation d'un ambassadeur ─────────────────────────
  section('SUPER_ADMIN → AMBASSADOR : invitation puis activation');
  const email = `ambassadeur.simulation.${Date.now()}@risac.org`;
  const invite = must(
    await api('/auth/invite', {
      method: 'POST',
      token: T.admin,
      body: { email, firstName: 'Grace', lastName: 'Simulation', role: 'AMBASSADOR', countryId: cd.id, provinceId: nk.id },
    }),
    'invitation',
  );
  const token = invite.activationUrl.split('token=')[1];
  let activated;
  await step(
    'SUPER_ADMIN',
    'Invitation acceptée (activation du compte invité)',
    'admin',
    async () => {
      activated = must(await api('/auth/activate', { method: 'POST', body: { token, otp: invite.devOtp, password: NEW_PWD } }), 'activation');
      return activated;
    },
    (n) => n.title === 'Invitation acceptée',
  );
  T.newAmb = activated.accessToken;
  ME.newAmb = activated.user;
  await connect('newAmb');
  await alsoNotified('SUPER_ADMIN', 'Compte invité activé : message d’accueil', 'newAmb', (n) => n.title === 'Bienvenue sur RISAC');

  // ───────────────────────── Rattachement à une structure ─────────────────────────
  section('REGIONAL_MANAGER → AMBASSADOR : rattachement à une structure qui a déjà des enfants');
  const legacy = (await api('/children', { token: T.admin })).data.items.find((c) => c.orphanage?.slug === 'centre-tumaini-beni' && c.status === 'ACTIVE');
  await step(
    'REGIONAL_MANAGER',
    'Ambassadeur principal rattaché à une structure',
    'newAmb',
    async () => must(await api(`/orphanages/${tumaini.id}/ambassadors`, { method: 'POST', token: T.regional, body: { ambassadorId: ME.newAmb.id, isPrimary: true } }), 'rattachement'),
    (n) => n.title === 'Nouvelle structure sous votre responsabilité',
    async (link) => {
      const mine = (await api('/users/my-children', { token: T.newAmb })).data ?? [];
      const has = !legacy || mine.some((g) => g.children.some((c) => c.id === legacy.id));
      const dash = (await api('/dashboard', { token: T.newAmb })).data;
      return {
        ok: has && (!legacy || dash.myChildren >= 1),
        detail: `${link.assignedChildren} enfant(s) confié(s) ; « Mes enfants » ${has ? 'contient' : 'NE contient PAS'} l’enfant déjà suivi ; tableau de bord : ${dash.myChildren} enfant(s)`,
      };
    },
  );

  // ───────────────────────── Affectation directe d'un enfant ─────────────────────────
  section('REGIONAL_MANAGER → AMBASSADOR : affectation d’un enfant');
  const ambChildren = (await api('/children', { token: T.ambassador })).data.items;
  const moved = ambChildren.find((c) => c.status === 'ACTIVE');
  await step(
    'REGIONAL_MANAGER',
    'Enfant confié à un ambassadeur',
    'newAmb',
    async () => must(await api(`/children/${moved.id}/assign`, { method: 'POST', token: T.regional, body: { ambassadorId: ME.newAmb.id } }), 'affectation'),
    (n) => n.title === 'Nouvel enfant sous votre responsabilité' && n.link === `/enfants/${moved.id}`,
    async () => {
      const visible = await api(`/children/${moved.id}`, { token: T.newAmb });
      const dash = (await api('/dashboard', { token: T.newAmb })).data;
      return { ok: visible.status === 200, detail: `dossier lisible par l’ambassadeur (HTTP ${visible.status}) ; tableau de bord : ${dash.myChildren} enfant(s)` };
    },
  );
  await alsoNotified('REGIONAL_MANAGER', 'Enfant retiré à l’ancien ambassadeur', 'ambassador', (n) => n.title === 'Un dossier ne vous est plus confié');

  // ───────────────────────── Dossier enfant : circuit de validation ─────────────────────────
  section('FIELD_AGENT → AMBASSADOR → … : nouveau dossier et validation');
  const created = must(
    await api('/children', {
      method: 'POST',
      token: T.agent,
      body: {
        orphanageId: tumaini.id,
        firstName: 'Neema',
        lastName: 'Simulation',
        sex: 'F',
        birthDate: '2017-03-02',
        admissionReason: 'Recueillie après déplacement',
        publicStory: 'Dossier créé par la simulation des notifications.',
        dossierData: {
          statut_pere: 'Decede',
          statut_mere: 'Inconnue',
          categorie: 'Orphelin de guerre',
          date_admission: '2026-10-01',
          motif: 'Recueillie apres deplacement',
          acte_naissance: 'uploads/acte.pdf',
          certificat_vulnerabilite: 'uploads/certificat.pdf',
          decision_juge: 'uploads/jugement.pdf',
        },
      },
    }),
    'création du dossier',
  );
  const newChild = created.child;
  await step(
    'FIELD_AGENT',
    'Dossier soumis : demande de validation',
    'newAmb',
    async () => must(await api(`/children/${newChild.id}/submit`, { method: 'POST', token: T.agent }), 'soumission'),
    (n) => n.kind === 'VALIDATION_REQUEST',
    async () => {
      const queue = (await api('/approvals/queue', { token: T.newAmb })).data ?? [];
      return { ok: queue.some((q) => q.entityId === newChild.id), detail: `file de validation : ${queue.length} demande(s)` };
    },
  );
  // Chaque étape est approuvée par la personne à qui elle revient, jusqu'à l'activation du dossier.
  const byId = Object.fromEntries(Object.entries(ME).map(([k, u]) => [u.id, k]));
  const since = new Date(Date.now() - 1000);
  for (let i = 0; i < 6; i++) {
    const history = (await api(`/approvals/for?kind=CHILD_DOSSIER&entityId=${newChild.id}`, { token: T.admin })).data ?? [];
    const active = history.find((r) => r.status === 'PENDING');
    if (!active) break;
    const now = active.steps.find((s) => s.status === 'PENDING');
    if (!now) break;
    const who = byId[now.approverId] ?? Object.keys(ME).find((k) => ME[k].role === now.role && k !== 'newAmb') ?? 'admin';
    // Le circuit fait passer la demande au rôle suivant : on prévient chaque valideur au passage.
    const countBefore = await unread(who);
    const res = await api(`/approvals/${active.id}/approve`, { method: 'POST', token: T[who], body: { comment: 'Validé (simulation)' } });
    check(`Étape ${now.order} (${now.role}) approuvée par ${who}`, res.status < 300, `HTTP ${res.status} ${res.status >= 300 ? JSON.stringify(res.data).slice(0, 160) : ''}`);
    if (res.status >= 300) break;
    void countBefore;
  }
  await sleep(700);
  const finalChild = (await api(`/children/${newChild.id}`, { token: T.admin })).data;
  const mine = (await api('/users/my-children', { token: T.newAmb })).data ?? [];
  const inMine = mine.some((g) => g.children.some((c) => c.id === newChild.id));
  const n = ((await api('/notifications', { token: T.newAmb })).data ?? []).find(
    (x) => new Date(x.createdAt) >= since && x.title === 'Nouvel enfant sous votre responsabilité' && x.link === `/enfants/${newChild.id}`,
  );
  const gotLive = live.newAmb.notifications.some((x) => x.link === `/enfants/${newChild.id}` && x.title === 'Nouvel enfant sous votre responsabilité');
  record(
    'FIELD_AGENT',
    'Dossier validé : enfant confié à l’ambassadeur valideur',
    'newAmb',
    finalChild.status === 'ACTIVE' && inMine && !!n && gotLive,
    `statut ${finalChild.status} · « Mes enfants » : ${inMine ? 'oui' : 'non'} · cloche : ${n ? 'oui' : 'non'} · ${gotLive ? 'reçue en direct' : 'PAS en direct'}`,
  );
  await alsoNotified('FIELD_AGENT', 'Dossier validé : résultat pour l’auteur', 'agent', (x) => x.kind === 'VALIDATION_RESULT');

  // ───────────────────────── Publications ─────────────────────────
  section('Publications et commentaires');
  const post = await step(
    'AMBASSADOR',
    'Publication dans le fil',
    'donor',
    async () => must(await api('/posts', { method: 'POST', token: T.ambassador, body: { content: 'Rentrée scolaire réussie à Goma : merci à tous les parrains.' } }), 'publication'),
    (x) => x.title === 'Nouvelle publication',
    async (p) => {
      const feed = (await api('/posts/feed', { token: T.donor })).data;
      const items = feed.items ?? feed;
      const ok = items.some((x) => x.id === p.id);
      return { ok, detail: ok ? 'publication visible dans le fil du bailleur' : 'publication ABSENTE du fil' };
    },
  );
  for (const key of ['partner', 'staff', 'national', 'auditor', 'finance']) {
    await alsoNotified('AMBASSADOR', 'Publication dans le fil', key, (x) => x.title === 'Nouvelle publication' && x.metadata?.postId === post?.id);
  }
  if (post) {
    await step(
      'DONOR',
      'Commentaire sur une publication',
      'ambassador',
      async () => must(await api(`/posts/${post.id}/comment`, { method: 'POST', token: T.donor, body: { content: 'Bravo, merci pour ces nouvelles !' } }), 'commentaire'),
      (x) => x.title === 'Nouveau commentaire sur votre publication',
    );

    section('MODERATOR → auteur : publication masquée');
    await step(
      'MODERATOR',
      'Publication masquée',
      'ambassador',
      async () => must(await api(`/posts/${post.id}/hide`, { method: 'POST', token: T.moderator, body: { reason: 'Vérification de la photo (simulation)' } }), 'masquage'),
      (x) => x.title === 'Publication masquée',
    );
    await api(`/posts/${post.id}/restore`, { method: 'POST', token: T.moderator });
  }

  section('ORPHANAGE_STAFF ↔ MODERATOR : ticket de support');
  const ticket = await step(
    'ORPHANAGE_STAFF',
    'Ticket de support ouvert',
    'moderator',
    async () => must(await api('/moderation/tickets', { method: 'POST', token: T.staff, body: { category: 'ACTIVATION', subject: 'Accès au dossier', body: 'Je ne vois pas le dossier psychologique.' } }), 'ticket'),
    (x) => /ticket|support/i.test(`${x.title} ${x.body}`),
  );
  if (ticket) {
    await step(
      'MODERATOR',
      'Réponse au ticket',
      'staff',
      async () => must(await api(`/moderation/tickets/${ticket.id}/respond`, { method: 'POST', token: T.moderator, body: { message: 'Le dossier est désormais visible.' } }), 'réponse'),
      (x) => /ticket|support|réponse/i.test(`${x.title} ${x.body}`),
    );
  }

  // ───────────────────────── Messagerie ─────────────────────────
  section('Canal de discussion : création, message, lecture');
  const channel = await step(
    'REGIONAL_MANAGER',
    'Ajout à un nouveau canal',
    'newAmb',
    async () => must(await api('/channels', { method: 'POST', token: T.regional, body: { type: 'REGIONAL', name: 'Coordination Beni (simulation)', memberIds: [ME.newAmb.id, ME.director.id, ME.staff.id] } }), 'canal'),
    (x) => x.title === 'Nouveau canal de discussion',
  );
  if (channel) {
    await step(
      'ORPHANAGE_DIRECTOR',
      'Message dans un canal',
      'newAmb',
      async () => must(await api(`/channels/${channel.id}/messages`, { method: 'POST', token: T.director, body: { content: 'Visite prévue jeudi à 10 h.' } }), 'message'),
      (x) => x.link === `/messages?canal=${channel.id}` && /Visite prévue/.test(x.body ?? ''),
      async (m) => {
        await sleep(300);
        const ok = live.newAmb.messages.some((x) => x.id === m.id);
        // Le socket était ouvert AVANT l'ajout au canal : c'est le cas qui ne recevait rien.
        return { ok, detail: ok ? 'message reçu en direct (socket ouvert avant l’ajout au canal)' : 'message PAS reçu en direct' };
      },
    );
    await alsoNotified('ORPHANAGE_DIRECTOR', 'Message dans un canal', 'regional', (x) => x.link === `/messages?canal=${channel.id}`);
    await api(`/channels/${channel.id}/messages`, { method: 'POST', token: T.staff, body: { content: 'Je serai présente.' } });
    await sleep(600);
    const threads = ((await api('/notifications', { token: T.newAmb })).data ?? []).filter((x) => x.metadata?.thread === `channel:${channel.id}` && !x.read);
    record('ORPHANAGE_STAFF', 'Second message : un seul fil mis à jour', 'newAmb', threads.length === 1 && /Je serai présente/.test(threads[0].body), `${threads.length} notification non lue pour le canal · « ${threads[0]?.body} »`);
    const beforeRead = await unread('newAmb');
    await api(`/channels/${channel.id}/read`, { method: 'POST', token: T.newAmb });
    const afterRead = await unread('newAmb');
    const left = ((await api('/notifications', { token: T.newAmb })).data ?? []).filter((x) => x.metadata?.channelId === channel.id && !x.read);
    // Ouvrir la conversation lit le fil des messages et l'avis d'ajout au canal.
    record('AMBASSADOR', 'Lecture du canal : notifications du canal marquées lues', 'newAmb', left.length === 0 && afterRead < beforeRead, `compteur ${beforeRead} → ${afterRead}, ${left.length} non lue(s) restante(s) pour le canal`);
  }

  // ───────────────────────── Dons et décaissements ─────────────────────────
  section('DONOR → … : don, puis décaissement');
  const don = must(
    await api('/payments/donations', { method: 'POST', token: T.donor, body: { kind: 'ONE_OFF', amount: 300, currency: 'USD', childId: moved.id, provider: 'FLUTTERWAVE' } }),
    'don',
  );
  const ref = (don.donation ?? don).reference;
  await step(
    'DONOR',
    'Don réglé (webhook du prestataire)',
    'donor',
    async () => must(await api('/payments/webhook', { method: 'POST', body: { reference: ref, status: 'SUCCESS', providerRef: `SIM-${Date.now()}` } }), 'webhook'),
    (x) => x.kind === 'PAYMENT',
  );
  const disb = await step(
    'ORPHANAGE_DIRECTOR',
    'Demande de décaissement',
    'newAmb',
    async () => must(await api('/disbursements', { method: 'POST', token: T.director, body: { amount: 80, reason: 'Uniformes scolaires (simulation)', childId: moved.id } }), 'décaissement'),
    (x) => x.kind === 'VALIDATION_REQUEST' && /^\/decaissements\//.test(x.link ?? ''),
    async () => {
      const dash = (await api('/dashboard', { token: T.newAmb })).data;
      return { ok: dash.disbursementsToConfirm >= 1, detail: `tableau de bord : ${dash.disbursementsToConfirm} demande(s) à confirmer` };
    },
  );
  if (disb) {
    await step(
      'AMBASSADOR',
      'Besoin confirmé : à payer',
      'finance',
      async () => must(await api(`/disbursements/${disb.id}/confirm`, { method: 'POST', token: T.newAmb }), 'confirmation'),
      (x) => /caissement/i.test(`${x.title} ${x.body}`),
    );
    await step(
      'ADMIN_FINANCE',
      'Décaissement payé',
      'director',
      async () => must(await api(`/disbursements/${disb.id}/pay`, { method: 'POST', token: T.finance, body: { method: 'MOBILE_MONEY', ref: 'SIM-PAY' } }), 'paiement'),
      (x) => /caissement|pay|vers/i.test(`${x.title} ${x.body}`),
    );
  }

  // ───────────────────────── Transfert ─────────────────────────
  section('ORPHANAGE_DIRECTOR → REGIONAL_MANAGER → AMBASSADOR : transfert d’enfant');
  const espoirChildren = (await api('/children', { token: T.director })).data.items.filter((c) => c.status === 'ACTIVE' && c.id !== moved.id);
  const toMove = espoirChildren[0];
  const transfer = toMove
    ? await step(
        'ORPHANAGE_DIRECTOR',
        'Demande de transfert',
        'regional',
        async () => must(await api(`/children/${toMove.id}/transfer`, { method: 'POST', token: T.director, body: { toOrphanageId: tumaini.id, reason: 'Rapprochement familial (simulation)' } }), 'transfert'),
        (x) => x.title === 'Demande de transfert d’enfant',
      )
    : null;
  if (transfer) {
    await step(
      'REGIONAL_MANAGER',
      'Transfert validé : enfant repris par l’ambassadeur principal',
      'newAmb',
      async () => must(await api(`/children/transfers/${transfer.id}/complete`, { method: 'POST', token: T.regional }), 'validation du transfert'),
      (x) => x.title === 'Nouvel enfant sous votre responsabilité' && x.link === `/enfants/${toMove.id}`,
      async () => {
        const v = await api(`/children/${toMove.id}`, { token: T.newAmb });
        return { ok: v.status === 200, detail: `dossier lisible par le nouvel ambassadeur (HTTP ${v.status})` };
      },
    );
    await alsoNotified('REGIONAL_MANAGER', 'Transfert effectué', 'director', (x) => x.title === 'Transfert d’enfant effectué');
  }

  // ───────────────────────── Diffusion ciblée ─────────────────────────
  section('SUPER_ADMIN / NATIONAL_MANAGER : diffusion ciblée');
  await step(
    'SUPER_ADMIN',
    'Diffusion ciblée par rôle',
    'partner',
    async () => must(await api('/notifications/broadcast', { method: 'POST', token: T.admin, body: { role: 'PARTNER', title: 'Rapport annuel disponible (simulation)' } }), 'diffusion'),
    (x) => x.kind === 'BROADCAST' && /Rapport annuel/.test(x.title),
  );
  await step(
    'NATIONAL_MANAGER',
    'Diffusion à son pays',
    'auditor',
    async () => must(await api('/notifications/broadcast', { method: 'POST', token: T.national, body: { role: 'ETHICS_AUDITOR', title: 'Audit éthique planifié (simulation)' } }), 'diffusion'),
    (x) => x.kind === 'BROADCAST' && /Audit éthique/.test(x.title),
  );

  // ───────────────────────── Promotion et reprise ─────────────────────────
  section('REGIONAL_MANAGER → SUPER_ADMIN → FIELD_AGENT : promotion au rôle d’ambassadeur, puis reprise');
  const letter = await step(
    'REGIONAL_MANAGER',
    'Lettre de promotion envoyée',
    'admin',
    async () =>
      must(
        await api('/promotions/letters', {
          method: 'POST',
          token: T.regional,
          body: { candidateId: ME.agent.id, requestedRole: 'AMBASSADOR', subject: 'Promotion de Jean Kambale', body: 'Agent de terrain exemplaire depuis deux ans, il connaît toutes les structures de Beni.' },
        }),
        'lettre',
      ),
    (x) => x.title === 'Nouvelle lettre de promotion',
  );
  if (letter) {
    await step(
      'SUPER_ADMIN',
      'Lettre validée',
      'regional',
      async () => must(await api(`/promotions/letters/${letter.id}/decide`, { method: 'POST', token: T.admin, body: { approve: true } }), 'décision'),
      (x) => /Lettre validée/.test(x.title),
    );
    await step(
      'REGIONAL_MANAGER',
      'Promotion exécutée (agent devenu ambassadeur)',
      'agent',
      async () => must(await api(`/promotions/letters/${letter.id}/execute`, { method: 'POST', token: T.regional }), 'promotion'),
      (x) => x.title === 'Vous êtes promu',
      async () => {
        // La promotion ferme les sessions : le compte se reconnecte et retrouve sa cloche.
        T.agent = await login(accounts.agent);
        const me = (await api('/auth/me', { token: T.agent })).data;
        return { ok: me.role === 'AMBASSADOR', detail: `nouveau rôle ${me.role} après reconnexion` };
      },
    );
    const transitions = (await api('/transitions', { token: T.regional })).data ?? [];
    const tr = transitions.find((x) => (x.user?.id ?? x.userId) === ME.agent.id && !x.grantedAt);
    if (tr) {
      await connect('agent');
      await step(
        'REGIONAL_MANAGER',
        'Accord de reprise de l’ancien espace',
        'agent',
        async () => must(await api(`/transitions/${tr.id}/grant`, { method: 'POST', token: T.regional }), 'accord'),
        (x) => x.title === 'Vous pouvez reprendre vos données',
      );
    } else {
      record('REGIONAL_MANAGER', 'Accord de reprise de l’ancien espace', 'agent', false, `transition introuvable (${transitions.length})`);
    }
  }

  for (const s of sockets) s.close();

  const failed = rows.filter((r) => !r.ok);
  console.log(`\n${rows.length - failed.length}/${rows.length} transmissions vérifiées`);
  for (const f of failed) console.log(`ÉCHEC  ${f.role} · ${f.flow} → ${f.recipient} : ${f.detail}`);
  require('fs').writeFileSync(path.join(__dirname, 'notifications-e2e.result.json'), JSON.stringify({ at: new Date().toISOString(), rows, checks: results }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  for (const s of sockets) s.close();
  process.exit(1);
});
