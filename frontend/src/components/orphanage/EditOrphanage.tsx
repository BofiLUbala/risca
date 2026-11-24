'use client';

import { useState } from 'react';
import { Pencil } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { t as tx } from '@/lib/i18n';

const DIRECT = ['SUPER_ADMIN', 'NATIONAL_MANAGER', 'REGIONAL_MANAGER'];

/**
 * Modification de la fiche d’une structure (PATCH /orphanages/:id). Le Super Admin, le responsable
 * national et le chef régional modifient directement ; le chef de la structure propose, et le
 * chef régional valide (circuit « modification de fiche »).
 */
export function EditOrphanage({ orphanage, onDone }: { orphanage: any; onDone: (message: string) => void }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({
    name: orphanage.name ?? '',
    city: orphanage.city ?? '',
    address: orphanage.address ?? '',
    description: orphanage.description ?? '',
    urgentNeeds: orphanage.urgentNeeds ?? '',
    totalPlaces: orphanage.totalPlaces ?? 0,
    occupiedPlaces: orphanage.occupiedPlaces ?? 0,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDirector = user?.role === 'ORPHANAGE_DIRECTOR' && user?.orphanage?.id === orphanage.id;
  if (!user || (!DIRECT.includes(user.role) && !isDirector)) return null;

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.type === 'number' ? Number(e.target.value) : e.target.value }));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const changed: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(form)) {
        if (v !== (orphanage[k] ?? (typeof v === 'number' ? 0 : ''))) changed[k] = v;
      }
      if (!Object.keys(changed).length) {
        setError(tx("Aucune modification à enregistrer."));
        setBusy(false);
        return;
      }
      const res: any = await api.patch(`/orphanages/${orphanage.id}`, changed);
      setOpen(false);
      onDone(res?.applied === false ? tx("Modification proposée : le chef régional doit la valider.") : tx("Fiche mise à jour."));
    } catch (e: any) {
      setError(e?.message ?? tx("La modification a échoué."));
    }
    setBusy(false);
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="btn-outline">
        <Pencil className="h-4 w-4" />
        {tx("Modifier la fiche")}
      </button>
    );
  }

  return (
    <div className="w-full rounded-xl border border-risac-200 bg-risac-50/60 p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label htmlFor="orph-name" className="label">{tx("Nom")}</label>
          <input id="orph-name" className="input" value={form.name} onChange={set('name')} />
        </div>
        <div>
          <label htmlFor="orph-city" className="label">{tx("Ville")}</label>
          <input id="orph-city" className="input" value={form.city} onChange={set('city')} />
        </div>
        <div>
          <label htmlFor="orph-address" className="label">{tx("Adresse")}</label>
          <input id="orph-address" className="input" value={form.address} onChange={set('address')} />
        </div>
        <div>
          <label htmlFor="orph-total" className="label">{tx("Places au total")}</label>
          <input id="orph-total" type="number" min={0} className="input" value={form.totalPlaces} onChange={set('totalPlaces')} />
        </div>
        <div>
          <label htmlFor="orph-occupied" className="label">{tx("Places occupées")}</label>
          <input id="orph-occupied" type="number" min={0} className="input" value={form.occupiedPlaces} onChange={set('occupiedPlaces')} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="orph-needs" className="label">{tx("Besoins urgents")}</label>
          <textarea id="orph-needs" className="input min-h-[64px]" value={form.urgentNeeds} onChange={set('urgentNeeds')} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="orph-desc" className="label">{tx("Présentation")}</label>
          <textarea id="orph-desc" className="input min-h-[64px]" value={form.description} onChange={set('description')} />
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
