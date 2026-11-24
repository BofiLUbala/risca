'use client';
import { promptDialog, confirmDialog } from '@/lib/dialog';

import { useState } from 'react';
import useSWR from 'swr';
import { CountrySelect } from '@/components/geo/GeoSelects';
import { FileCog, Plus, Trash2 } from 'lucide-react';
import { api, fetcher } from '@/lib/api';
import { SkeletonList } from '@/components/ui/Loading';
import { t } from '@/lib/i18n';

const TYPES = ['TEXT', 'LONGTEXT', 'NUMBER', 'DATE', 'BOOLEAN', 'SELECT', 'MULTISELECT', 'FILE', 'PHOTO'];

export default function TemplatesPage() {
  const { data: countries } = useSWR<any[]>('/geo/countries', fetcher);
  const [countryId, setCountryId] = useState('');
  const { data: template, isLoading, mutate } = useSWR<any>(
    countryId ? `/templates/country/${countryId}` : null,
    fetcher,
  );
  const [error, setError] = useState<string | null>(null);

  async function addField(sectionId: string) {
    const labelFr = await promptDialog(t("Libelle du champ (francais) ?"));
    if (!labelFr) return;
    const type = await promptDialog(t("Type ? ({v0})", { v0: TYPES.join(', ') }), 'TEXT');
    const required = await confirmDialog(t("Ce champ est-il obligatoire ?"));
    const key = labelFr
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');

    setError(null);
    try {
      await api.post(`/templates/sections/${sectionId}/fields`, {
        key,
        labelFr,
        labelEn: labelFr,
        type: type ?? 'TEXT',
        required,
      });
      mutate();
    } catch (e: any) {
      setError(e?.message ?? t("Ajout impossible"));
    }
  }

  const slugKey = (label: string) =>
    label
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');

  /** Pays sans modèle : on le crée, puis on y ajoute les sections. */
  async function createTemplate() {
    const country = countries?.find((c) => c.id === countryId);
    const name = await promptDialog(t("Nom du modèle ?"), t("Dossier enfant {v0}", { v0: country?.iso2 ?? '' }).trim());
    if (!name) return;
    setError(null);
    try {
      await api.post('/templates', { countryId, name });
      mutate();
    } catch (e: any) {
      setError(e?.message ?? t("Création impossible"));
    }
  }

  async function addSection() {
    const labelFr = await promptDialog(t("Titre de la section (francais) ?"));
    if (!labelFr) return;
    setError(null);
    try {
      await api.post(`/templates/${template.id}/sections`, {
        key: slugKey(labelFr),
        labelFr,
        labelEn: labelFr,
        order: (template.sections?.length ?? 0) + 1,
      });
      mutate();
    } catch (e: any) {
      setError(e?.message ?? t("Ajout impossible"));
    }
  }

  async function removeField(fieldId: string) {
    if (!await confirmDialog(t("Supprimer ce champ du modele ?"))) return;
    await api.del(`/templates/fields/${fieldId}`);
    mutate();
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="page-title">{t("Modèles de dossier")}</h1>
        <p className="mt-1 text-sm text-ink-500">
          {t("Les champs et documents requis varient selon le pays. Ajouter un pays ou un champ ne demande aucun changement de code.")}
        </p>
      </div>

      <div className="card card-pad">
        <label htmlFor="country" className="label">
          {t("Pays")}
        </label>
        <CountrySelect id="country" value={countryId} onChange={(id) => setCountryId(id)} className="sm:w-80" />
      </div>

      {error && <p className="rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</p>}

      {!countryId ? (
        <div className="card card-pad flex items-center gap-3 text-sm text-ink-500">
          <FileCog className="h-5 w-5 text-ink-400" />
          {t("Choisissez un pays pour afficher son modele de dossier.")}
        </div>
      ) : isLoading ? (
        <SkeletonList rows={4} />
      ) : !template ? (
        <div className="card card-pad flex flex-wrap items-center justify-between gap-3 text-sm text-ink-500">
          <span>{t("Aucun modele pour ce pays.")}</span>
          <button type="button" onClick={createTemplate} className="btn-primary">
            <Plus className="h-4 w-4" />
            {t("Créer le modèle")}
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-ink-500">
              {template.name}{' '}{t("· version")}{' '}{template.version} &middot; {template.sections.length}{' '}
              {t("sections")}
            </p>
            <button type="button" onClick={addSection} className="btn-outline">
              <Plus className="h-4 w-4" />
              {t("Ajouter une section")}
            </button>
          </div>

          {template.sections.map((s: any) => (
            <section key={s.id} className="card card-pad">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="card-title">{s.labelFr}</h2>
                  <p className="text-xs text-ink-400">
                    {t("cle :")}{' '}{s.key}{' '}{t("· visibilite :")}{' '}{s.visibility}
                  </p>
                </div>
                <button onClick={() => addField(s.id)} className="btn-soft h-9">
                  <Plus className="h-4 w-4" />
                  {t("Champ")}
                </button>
              </div>

              <div className="divide-y divide-ink-100">
                {s.fields.map((f: any) => (
                  <div key={f.id} className="flex flex-wrap items-center gap-3 py-2.5">
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm text-ink-800">
                        {f.labelFr}
                        {f.required && <span className="ml-1 text-accent-coral">*</span>}
                      </span>
                      <span className="block text-xs text-ink-400">
                        {f.key} &middot; {f.type}
                        {f.options?.length ? ` (${f.options.join(', ')})` : ''}
                      </span>
                    </span>
                    <span className="chip bg-ink-100 text-ink-500">{f.visibility}</span>
                    <button
                      onClick={() => removeField(f.id)}
                      className="btn-ghost h-8 w-8 p-0 text-ink-400 hover:text-accent-coral"
                      aria-label={t("Supprimer")}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
