/**
 * Clés SWR partagées par la cloche (barre du haut) et la page Notifications : la lecture d’une
 * notification sur la page met à jour le compteur, et l’événement temps réel `notification:new`
 * relit les deux.
 */
export const NOTIFICATIONS_KEY = '/notifications';
export const NOTIFICATION_COUNT_KEY = '/notifications/count';
/** Données du tableau de bord du rôle (app/(app)/tableau-de-bord/page.tsx). */
export const DASHBOARD_KEY = '/dashboard';
