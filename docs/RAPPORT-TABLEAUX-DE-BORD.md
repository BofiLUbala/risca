# Simulation en temps réel des tableaux de bord : rapport (24/11/2026)

Stack locale uniquement : Postgres Docker (base `risac_notif`, jeu de données `npm run seed`), API `backend/`, site `frontend/` (port 3100), application mobile en version web (port 8081). Un compte de test par rôle (12 rôles).

## Résumé

| Contrôle | Résultat |
|---|---|
| Appels API du site et du mobile qui tombent sur une vraie route | **222 / 222** |
| Champs lus par les 12 tableaux de bord présents dans la réponse de l'API | **12 / 12 tableaux, aucun champ manquant** |
| Simulation : 12 tableaux ouverts, 18 cas, chiffre transmis **et** affiché en direct | **54 / 54** (avant : 0 en direct, 3 non transmis) |
| Actions faites à la main par clics (5 parcours) | **5 / 5** |
| Site web : chaque page de chaque rôle, avec capture | **224 passées**, 28 sans objet, 0 échec |
| Application mobile : 12 rôles, tous les onglets | **12 / 12** |
| Tests backend | **52 / 52** ; types OK backend, site, mobile |

## 1. Câblage des écrans

Script : `node e2e/wiring-audit.mjs` (détail dans `e2e/results/wiring-static.json`).

- 207 routes backend ; 222 appels API (web 182, mobile 40) ; **222 câblés**.
- Fonctions du backend qui n'avaient **aucun écran**, désormais câblées : modification d'un dossier enfant, changement de statut d'un enfant, modification d'une fiche d'orphelinat, création d'un modèle de dossier et d'une section.
- Encore sans écran dédié (à décider) : modification d'un projet (`PATCH /projects/:id`), modification d'un champ de modèle (`PATCH /templates/fields/:id`), liste du personnel d'une structure (`GET /orphanages/:id/staff`), réglages des pays et provinces (`PATCH /geo/...`).
- Sans écran par conception : webhook des prestataires de paiement, application automatique d'une modification validée, finalisation d'un dossier (automatique au dernier accord).

## 2. Simulation en temps réel des 12 tableaux de bord

Spec : `e2e/tests/dashboards-live.spec.ts` (`npx playwright test --project=dashboards-live dashboards-live`).

Les 12 tableaux restent ouverts en même temps, chacun avec son compte. Après chaque cas, on vérifie que le chiffre de `GET /dashboard` a bougé (donnée transmise), puis qu'il a bougé **à l'écran sans recharger** (direct).

Les 18 cas : agent enregistre un enfant · agent soumet · ambassadeur valide · chef régional valide · don de 250 USD · contribution partenaire de 500 USD · demande de décaissement · confirmation par l'ambassadeur · paiement par l'Admin Finance · publication · signalement grave · masquage par le modérateur · ticket de support · évaluation psychologique · invitation · gel de compte · parrainage mensuel · demande de transfert.

| Rôle | Chiffres vérifiés | Résultat |
|---|---|---|
| SUPER_ADMIN | Enfants suivis, Fonds collectés, Utilisateurs, publications, signalements, tickets, invitations | transmis, en direct |
| ADMIN_FINANCE | À approuver, Justificatifs attendus, total des dons | transmis, en direct |
| MODERATOR | Signalements ouverts, Signalements graves, Contenus masqués, Tickets ouverts | transmis, en direct |
| ETHICS_AUDITOR | Entrées d'audit, Signalements graves, Comptes gelés, nombre de dons | transmis, en direct |
| NATIONAL_MANAGER | Enfants suivis, Fonds reçus, Fonds décaissés | transmis, en direct |
| REGIONAL_MANAGER | Enfants, En validation, À valider, Actifs, transferts en attente | transmis, en direct |
| AMBASSADOR | À valider, Mes enfants, Fonds levés, Décaissements à confirmer, publications, enfants parrainés | transmis, en direct |
| FIELD_AGENT | Enfants recensés, En attente de validation | transmis, en direct |
| ORPHANAGE_DIRECTOR | Enfants accueillis, Dossiers à finaliser, Solde disponible, Justificatifs attendus, transferts | transmis, en direct (solde corrigé) |
| ORPHANAGE_STAFF | Enfants de la structure, Séances réalisées, Sans évaluation initiale | transmis, en direct |
| DONOR | Total donné, Enfants soutenus, Engagement mensuel | transmis, en direct |
| PARTNER | Contribution totale | transmis, en direct |

## 3. Actions faites à la main (vrais clics)

Spec : `e2e/tests/actions-ui.spec.ts`. Captures dans `e2e/screenshots/actions-ui/`.

1. Le chef régional ouvre un dossier, clique « Modifier », change l'histoire publique : enregistré.
2. La directrice clique « Modifier » sur le même dossier : proposition envoyée, elle arrive dans la file de validation de l'ambassadeur.
3. Le chef régional clique « Changer le statut » → Réunifié : statut enregistré, la directrice reçoit une notification.
4. La directrice clique « Modifier la fiche » de son orphelinat : proposition ; le chef régional clique « Valider » ; la fiche est mise à jour.
5. Le Super Admin choisit un pays sans modèle, clique « Créer le modèle » puis « Ajouter une section » : modèle et section créés.

## 4. Défauts trouvés et corrigés

| Défaut | Effet | Correction | Preuve |
|---|---|---|---|
| Tableaux de bord relus seulement toutes les 60 s | aucun chiffre ne bougeait en direct | signal serveur `dashboard:changed` après chaque écriture réussie (regroupé sur 1,5 s, sans donnée) ; le site et le mobile relisent `/dashboard` à ce signal, à chaque notification et au retour sur l'onglet | 54/54 en direct ; `data-changed.interceptor.spec.ts` |
| « Solde disponible » de la directrice = fonds général seulement | 0 $ affiché alors que 712,50 $ attendaient pour ses enfants | solde = structure + enfants + projets, détail affiché sous le chiffre | cas 5 et 9 ; test `orphanageFunds` |
| Pas d'écran pour modifier un dossier enfant | modification possible seulement par l'API | bouton « Modifier » (direct pour les responsables et l'ambassadeur assigné, proposition sinon) | clics 1 et 2 |
| Pas d'écran pour changer le statut d'un enfant, aucune notification | réunification, adoption, sortie impossibles à saisir | bouton « Changer le statut » ; la chaîne de supervision est prévenue | clic 3 ; test unitaire |
| Pas d'écran pour modifier une fiche d'orphelinat | besoins et places figés | bouton « Modifier la fiche » (proposition validée par le chef régional) | clic 4 |
| Pas de création de modèle ni de section | un nouveau pays restait sans modèle de dossier | « Créer le modèle », « Ajouter une section » | clic 5 |
| Application mobile (version web) : plantage sur « Activez les notifications » | `Linking.openSettings is not a function` | bouton « Ouvrir les réglages » affiché seulement sur téléphone | vérifié dans le navigateur |
| Tests de bout en bout bloqués par l'écran « Activez les notifications » | les 12 connexions web et mobile échouaient | les tests passent l'écran comme un utilisateur (« Continuer sans ») | 12/12 connexions web, 12/12 parcours mobile |

## 5. Parcours de toutes les pages

- **Site web** (`npx playwright test --project=setup --project=desktop-1440`) : connexion réelle par le formulaire pour les 12 rôles, puis chaque page accessible au rôle, avec capture, contrôle des erreurs JavaScript, des réponses 5xx et des appels API en erreur, et un contrôle de la garde de route sur une page interdite. **224 passées, 0 échec.** Les 28 cas « sans objet » sont des pages de détail pour lesquelles le rôle n'a aucun élément dans son périmètre (ex. un bailleur n'a pas de décaissement à ouvrir). Deux pages ont d'abord échoué pendant que je les modifiais (recompilation) ; rejouées, elles passent.
- **Application mobile** (`--project=expo-web-390`) : 12 rôles sur 12 (connexion, accueil, fil, enfants, validations, messages, profil, dossier enfant), sans erreur.

## Limites

- Push Firebase non testé (pas de configuration locale).
- Mobile testé en version web, pas dans un émulateur Android.
- Les scénarios consomment le jeu de données : pour les rejouer, recréer la base (`dropdb`/`createdb`, `prisma db push`, `npm run seed`).
