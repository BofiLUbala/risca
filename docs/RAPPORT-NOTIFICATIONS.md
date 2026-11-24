# Notifications et transmissions entre rôles : rapport de simulation (24/11/2026)

Stack locale uniquement : Postgres Docker (`risac_postgres`, base `risac_notif`), API `backend/` (`preview risac-api-notif`), site `frontend/` (port 3100). Comptes de test du jeu de données (`prisma/seed.ts`), un par rôle, plus un ambassadeur invité pendant la simulation.

Preuve principale : `backend/test/notifications-e2e.js`. Pour chaque flux, le script vérifie quatre choses chez le destinataire : la donnée arrive (tableau de bord, « Mes enfants », file de validation, fil), la notification est enregistrée, le compteur de la cloche monte, et l'événement `notification:new` arrive en direct sur son socket.

| Résultat | Avant (code de `main`, bc8cf56) | Après |
|---|---|---|
| Simulation de bout en bout | **6 / 36** | **36 / 36** |
| Tests unitaires backend (`npx jest`) | 32 | **46 / 46** (+14 dans `notifications.flows.spec.ts`) |
| `tsc --noEmit` backend, frontend, mobile | OK | OK |

## Causes racines

1. **La cloche ne se mettait jamais à jour en direct.** Aucune notification n'était émise sur le socket : `ChannelsGateway.pushToUser` existait mais n'était appelé nulle part, et la cloche web relisait le compteur toutes les 45 s sans jamais relire la liste. → Nouveau `RealtimeService` (commun) ; `NotificationsService.notify/notifyMany` émettent `notification:new` dans la salle `user:<id>` de chaque destinataire ; la barre du haut écoute l'événement et relit compteur + liste (clés SWR partagées) ; l'écran profil mobile aussi.
2. **En production, le socket du site visait `http://localhost:4000`.** La publication du site ne fournit que `NEXT_PUBLIC_API_ORIGIN`, pas `NEXT_PUBLIC_WS_URL`. Messagerie et cloche n'étaient donc jamais en direct sur le site publié. → `lib/socket.ts` se replie sur `API_ORIGIN` (le relais Worker transmet déjà les WebSocket).
3. **Les messages de canal ne créaient aucune notification** (choix « push seul ») : sans Firebase configuré ou sans appareil enregistré, rien n'arrivait. Un membre ajouté à un canal après l'ouverture de son socket ne recevait pas non plus les messages en direct. → Un fil par canal dans la cloche (mis à jour à chaque message, pas une ligne par message), push conservé (neutre pour les canaux liés à un enfant). Les messages sont aussi diffusés dans la salle personnelle de chaque membre. La lecture du canal marque ses notifications comme lues. L'ajout à un canal (création, ajout de membre, canal de parrainage) prévient les nouveaux membres.
4. **Rien ne prévenait un ambassadeur quand on lui confiait un enfant ou une structure**, et le rattachement à une structure ne lui donnait aucun enfant (le tableau de bord et « Mes enfants » ne comptent que les affectations d'enfants). → Notifications sur : affectation directe (`assignAmbassador`, avec retrait signalé à l'ancien ambassadeur et rattachement automatique à la structure de l'enfant), fin du circuit de validation (`finalizeApproval`), transfert validé, rattachement et retrait d'une structure. Le rattachement d'un ambassadeur principal (ou du seul ambassadeur) lui confie les enfants actifs de la structure qui n'avaient aucun ambassadeur.
5. **Autres émetteurs manquants** : commentaire sur une publication (auteur non prévenu), activation d'un compte invité (personne qui a invité non prévenue), demande et validation d'un transfert d'enfant.
6. **Réponse à un ticket sans texte** : la réponse vide était enregistrée puis l'API plantait (500) avant la notification. → Refus propre (400).

## Détail par rôle et par flux

« Avant » : même script, même jeu de données, contre le code de `main` non modifié.

| Rôle émetteur | Flux | Destinataire | Avant | Cause | Correction | Preuve |
|---|---|---|---|---|---|---|
| SUPER_ADMIN | Invitation acceptée | Super Admin (qui a invité) | ❌ aucune notification | émetteur absent | `auth.activate` prévient `invitedBy` | e2e |
| SUPER_ADMIN | Compte activé : accueil | Ambassadeur invité | ❌ | émetteur absent | notification d'accueil (sans push) | e2e |
| REGIONAL_MANAGER | Ambassadeur principal rattaché à une structure | Ambassadeur | ❌ ni notification, ni enfant dans « Mes enfants » | aucun émetteur ; lien structure ≠ affectation | notification + enfants sans ambassadeur confiés | e2e + unit |
| REGIONAL_MANAGER | Enfant confié à un ambassadeur | Ambassadeur | ❌ (donnée OK, aucune notification) | émetteur absent | `assignAmbassador` notifie | e2e + unit |
| REGIONAL_MANAGER | Enfant retiré à l'ancien ambassadeur | Ancien ambassadeur | ❌ | émetteur absent | notification de retrait | e2e + unit |
| FIELD_AGENT | Dossier soumis : validation attendue | Ambassadeur | ⚠️ enregistrée, pas en direct | pas d'émission socket | émission `notification:new` | e2e |
| FIELD_AGENT | Dossier validé : enfant confié | Ambassadeur valideur | ❌ | `finalizeApproval` muet | notification « Nouvel enfant » | e2e |
| FIELD_AGENT | Dossier validé : résultat | Agent auteur | ✅ | — | — | e2e |
| AMBASSADOR | Publication dans le fil | Bailleur | ⚠️ pas en direct | pas d'émission socket | émission | e2e |
| AMBASSADOR | Publication dans le fil | Partenaire, personnel, national, auditeur, finance | ✅ enregistrée | — | (en direct désormais) | e2e |
| DONOR | Commentaire sur une publication | Ambassadeur auteur | ❌ | émetteur absent | `posts.comment` notifie | e2e + unit |
| MODERATOR | Publication masquée | Auteur | ⚠️ pas en direct | pas d'émission socket | émission | e2e |
| ORPHANAGE_STAFF | Ticket de support ouvert | Modérateur | ⚠️ pas en direct | idem | émission | e2e |
| MODERATOR | Réponse au ticket | Personnel | ⚠️ pas en direct ; 500 si texte vide | idem + validation absente | émission + 400 | e2e |
| REGIONAL_MANAGER | Ajout à un canal | Membres ajoutés | ❌ | émetteur absent | notification + entrée dans la salle du canal | e2e + unit |
| ORPHANAGE_DIRECTOR | Message dans un canal | Ambassadeur, chef régional | ❌ ni cloche, ni message en direct | push seul ; salle du canal non rejointe | fil dans la cloche + diffusion aux salles personnelles | e2e + unit |
| ORPHANAGE_STAFF | Second message | Ambassadeur | ❌ | — | un seul fil non lu, mis à jour | e2e + unit |
| AMBASSADOR | Lecture du canal | Lui-même | ❌ | — | notifications du canal marquées lues | e2e + unit |
| DONOR | Don réglé | Bailleur | ⚠️ pas en direct | pas d'émission socket | émission | e2e |
| ORPHANAGE_DIRECTOR | Demande de décaissement | Ambassadeur | ⚠️ pas en direct | idem | émission | e2e |
| AMBASSADOR | Besoin confirmé | Admin Finance | ⚠️ pas en direct | idem | émission | e2e |
| ADMIN_FINANCE | Décaissement payé | Chef d'orphelinat | ⚠️ pas en direct | idem | émission | e2e |
| ORPHANAGE_DIRECTOR | Demande de transfert | Chef régional / national | ❌ | émetteur absent | notification aux décideurs et à la chaîne de supervision | e2e |
| REGIONAL_MANAGER | Transfert validé | Nouvel ambassadeur principal | ❌ | émetteur absent | notification « Nouvel enfant » | e2e |
| REGIONAL_MANAGER | Transfert validé | Chef d'orphelinat | ❌ | émetteur absent | notification « Transfert effectué » | e2e |
| SUPER_ADMIN | Diffusion ciblée | Partenaire | ⚠️ pas en direct | pas d'émission socket | émission | e2e |
| NATIONAL_MANAGER | Diffusion ciblée | Auditeur éthique | ⚠️ pas en direct | idem | émission | e2e |
| REGIONAL_MANAGER | Lettre de promotion | Super Admin n°1 | ⚠️ pas en direct | idem | émission | e2e |
| SUPER_ADMIN | Lettre validée | Chef régional | ⚠️ pas en direct | idem | émission | e2e |
| REGIONAL_MANAGER | Promotion exécutée (agent → ambassadeur) | Agent promu | ⚠️ pas en direct | idem | émission | e2e |
| REGIONAL_MANAGER | Accord de reprise après promotion | Agent promu | ⚠️ pas en direct | idem | émission | e2e |

Cloche du site vérifiée dans le navigateur (compte Ambassadeur, page Notifications ouverte) : une diffusion envoyée pendant que la page est ouverte apparaît sans rechargement (compteur 1 → 2) ; « Tout marquer comme lu » remet la cloche à zéro immédiatement.

## Non couvert ou à faire

- **Push (Firebase)** : non testé de bout en bout, la configuration Firebase locale n'existe pas. Le code d'envoi n'a pas changé ; les nouvelles notifications passent par le même `PushService`. À vérifier en production après déploiement.
- **Mobile** : vérifié par `tsc` seulement, pas dans un émulateur. La liste du profil se met à jour à l'ouverture de l'onglet, toutes les 60 s, et en direct (socket ouvert par l'onglet Profil ou Messages). Il n'y a pas de pastille de compteur sur la barre d'onglets mobile.
- Le script e2e consomme le jeu de données : pour le relancer, recréer la base (`dropdb`/`createdb`, `prisma db push`, `npm run seed`) et déplacer un enfant actif vers le centre Tumaini sans affectation (voir l'en-tête du script).
- Rien n'est commité ni poussé : un push sur `backend/` reconstruit l'API de production, un push sur `frontend/` publie le site, un push sur `mobile/` publie une version alpha.
