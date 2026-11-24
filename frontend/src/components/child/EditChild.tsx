'use client';

import { useState } from 'react';
import { Pencil } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { t as tx } from '@/lib/i18n';

/** Peuvent écrire ou proposer une modification (PATCH /children/:id) ; l'auditeur est en lecture seule. */
const EDITORS = ['SUPER_ADMIN', 'NATIONAL_MANAGER', 'REGIONAL_MANAGER', 'AMBASSADOR', 'ORPHANAGE_DIRECTOR', 'ORPHANAGE_STAFF', 'FIELD_AGENT'];

/**
 * Modification des informations du dossier. Le Super Admin, le responsable national, le chef
 * régional et l’ambassadeur assigné modifient directement ; les autres font une proposition que
 * l’ambassadeur valide (circuit « mise à jour du dossier »).
 */
export function EditChild({ child, onDone }: { child: any; onDone: (message: string) => void }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({
    firstName: child.firstName ?? '',
    lastName: child.lastName ?? '',
    birthDate: child.birthDate ? String(child.birthDate).slice(0, 10) : '',
    admissionReason: child.admissionReason ?? '',
    publicStory: child.publicStory ?? '',
    changeNote: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user || !EDITORS.includes(user.role)) return null;

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      // Seuls les champs changés partent : une proposition ne porte que ce qui bouge.
      const changed: Record<string, string> = {};
      if (form.firstName.trim() && form.firstName.trim() !== child.firstName) changed.firstName = form.firstName.trim();
      if (form.lastName.trim() && form.lastName.trim() !== child.lastName) changed.lastName = form.lastName.trim();
      if (form.birthDate && form.birthDate !== String(child.birthDate ?? '').slice(0, 10)) changed.birthDate = form.birthDate;
      if (form.admissionReason !== (child.admissionReason ?? '')) changed.admissionReason = form.admissionReason;
      if (form.publicStory !== (child.publicStory ?? '')) changed.publicStory = form.publicStory;
      if (!Object.keys(changed).length) {
        setError(tx("Aucune modification à enregistrer."));
        setBusy(false);
        return;
      }
      const res: any = await api.patch(`/children/${child.id}`, { ...changed, changeNote: form.changeNote.trim() || undefined });
      setOpen(false);
      onDone(
        res?.applied === false
          ? tx("Modification proposée : l’ambassadeur assigné doit la valider.")
          : tx("Dossier mis à jour."),
      );
    } catch (e: any) {
      setError(e?.message ?? tx("La modification a échoué."));
    }
    setBusy(false);
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="btn-outline">
        <Pencil className="h-4 w-4" />
        {tx("Modifier")}
      </button>
    );
  }

  return (
    <div className="w-full rounded-xl border border-risac-200 bg-risac-50/60 p-4 sm:w-[28rem]">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="edit-first" className="label">{tx("Prénom")}</label>
          <input id="edit-first" className="input" value={form.firstName} onChange={set('firstName')} />
        </div>
        <div>
          <label htmlFor="edit-last" className="label">{tx("Nom")}</label>
          <input id="edit-last" className="input" value={form.lastName} onChange={set('lastName')} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="edit-birth" className="label">{tx("Date de naissance")}</label>
          <input id="edit-birth" type="date" className="input" value={form.birthDate} onChange={set('birthDate')} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="edit-reason" className="label">{tx("Motif d’admission")}</label>
          <textarea id="edit-reason" className="input min-h-[64px]" value={form.admissionReason} onChange={set('admissionReason')} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="edit-story" className="label">{tx("Histoire publique")}</label>
          <textarea id="edit-story" className="input min-h-[64px]" value={form.publicStory} onChange={set('publicStory')} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="edit-note" className="label">{tx("Note de modification")}</label>
          <input id="edit-note" className="input" value={form.changeNote} onChange={set('changeNote')} placeholder={tx("Pourquoi ce changement")} />
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-rose-700">
          {error}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <button type="button" onClick={save} disabled={busy} aria-busy={busy} className="btn-primary">
          {busy ? tx("Enregistrement…") : tx("Enregistrer")}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="btn-ghost">
          {tx("Annuler")}
        </button>
      </div>
    </div>
  );
}
