'use client';

import { useState } from 'react';
import { RefreshCcw } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { t as tx, localized } from '@/lib/i18n';

/** Rôles autorisés par l'API (PATCH /children/:id/status) ; l'ambassadeur seulement pour ses enfants. */
const ALLOWED = ['SUPER_ADMIN', 'NATIONAL_MANAGER', 'REGIONAL_MANAGER', 'AMBASSADOR'];

/** Statuts de suivi qu'un responsable peut poser à la main (le circuit de validation gère les autres). */
const STATUS_LABEL: Record<string, string> = localized({
  ACTIVE: 'Actif',
  REUNIFIED: 'Réunifié avec sa famille',
  ADOPTED: 'Adopté',
  ADULT: 'Majeur',
  AFTERCARE: 'Accompagnement après la sortie',
  MISSING: 'Disparu',
  DECEASED: 'Décédé',
});

/**
 * Changement de statut d’un enfant (réunification, adoption, majorité, sortie…). Le motif est
 * gardé dans l’historique du dossier ; la chaîne de supervision est prévenue.
 */
export function ChangeChildStatus({ childId, current, onDone }: { childId: string; current: string; onDone: () => void }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user || !ALLOWED.includes(user.role)) return null;

  async function save() {
    if (!status) return;
    setBusy(true);
    setError(null);
    try {
      await api.patch(`/children/${childId}/status`, { status, reason: reason.trim() || undefined });
      setOpen(false);
      setStatus('');
      setReason('');
      onDone();
    } catch (e: any) {
      setError(e?.message ?? tx("Le changement de statut a échoué."));
    }
    setBusy(false);
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="btn-outline">
        <RefreshCcw className="h-4 w-4" />
        {tx("Changer le statut")}
      </button>
    );
  }

  return (
    <div className="w-full rounded-xl border border-risac-200 bg-risac-50/60 p-4 sm:w-96">
      <label htmlFor="child-status" className="label">
        {tx("Nouveau statut")}
      </label>
      <select id="child-status" className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
        <option value="">{tx("Choisir un statut")}</option>
        {Object.entries(STATUS_LABEL)
          .filter(([k]) => k !== current)
          .map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
      </select>
      <label htmlFor="child-status-reason" className="label mt-3">
        {tx("Motif")}
      </label>
      <textarea
        id="child-status-reason"
        className="input min-h-[72px]"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder={tx("Ce qui justifie ce changement (gardé dans l’historique)")}
      />
      {error && (
        <p role="alert" className="mt-2 text-xs text-rose-700">
          {error}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <button type="button" onClick={save} disabled={busy || !status} aria-busy={busy} className="btn-primary">
          {busy ? tx("Enregistrement…") : tx("Enregistrer le statut")}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="btn-ghost">
          {tx("Annuler")}
        </button>
      </div>
    </div>
  );
}
