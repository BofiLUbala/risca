'use client';

import useSWR from 'swr';
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { COLLAPSE_EVENT } from '@/components/dashboard/widgets';
import { fetcher } from '@/lib/api';
import { DASHBOARD_KEY } from '@/lib/notifications';
import { useAuth } from '@/lib/auth-context';
import { ROLE_LABEL } from '@/lib/roles';
import { PageLoading } from '@/components/ui/Loading';
import { RoleActions } from '@/components/dashboard/RoleActions';
import { TransitionCard } from '@/components/dashboard/TransitionCard';
import { SuperAdminBoard } from '@/components/dashboard/boards/SuperAdmin';
import { FinanceBoard } from '@/components/dashboard/boards/Finance';
import { ModeratorBoard } from '@/components/dashboard/boards/Moderator';
import { AuditorBoard } from '@/components/dashboard/boards/Auditor';
import { NationalBoard } from '@/components/dashboard/boards/National';
import { RegionalBoard } from '@/components/dashboard/boards/Regional';
import { AmbassadorBoard } from '@/components/dashboard/boards/Ambassador';
import { DirectorBoard } from '@/components/dashboard/boards/Director';
import { StaffBoard } from '@/components/dashboard/boards/Staff';
import { AgentBoard } from '@/components/dashboard/boards/Agent';
import { DonorBoard } from '@/components/dashboard/boards/Donor';
import { PartnerBoard } from '@/components/dashboard/boards/Partner';
import { t, geoName } from '@/lib/i18n';


export default function DashboardPage() {
  const { user } = useAuth();
  // Relu toutes les 60 s, au retour sur l’onglet, et aussitôt qu’une notification arrive (Topbar).
  const { data, isLoading } = useSWR<any>(DASHBOARD_KEY, fetcher, { refreshInterval: 60000, revalidateOnFocus: true });

  if (isLoading || !data || !user) return <PageLoading />;

  const boards: Record<string, React.ComponentType<{ data: any }>> = {
    SUPER_ADMIN: SuperAdminBoard,
    ADMIN_FINANCE: FinanceBoard,
    MODERATOR: ModeratorBoard,
    ETHICS_AUDITOR: AuditorBoard,
    NATIONAL_MANAGER: NationalBoard,
    REGIONAL_MANAGER: RegionalBoard,
    AMBASSADOR: AmbassadorBoard,
    ORPHANAGE_DIRECTOR: DirectorBoard,
    ORPHANAGE_STAFF: StaffBoard,
    FIELD_AGENT: AgentBoard,
    DONOR: DonorBoard,
    PARTNER: PartnerBoard,
  };

  const Board = boards[user.role];

  return (
    <div className="space-y-7">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink-950 sm:text-2xl">
            {t("Bonjour")}{' '}<span className="mark-sun">{user.firstName}</span>
          </h1>
          <p className="mt-1 text-sm text-ink-500">
            {ROLE_LABEL[user.role]}
            {user.orphanage ? ` · ${user.orphanage.name}` : ''}
            {user.province ? ` · ${geoName(user.province)}` : ''}
            {user.country && !user.province ? ` · ${geoName(user.country)}` : ''}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            className="btn-outline"
            onClick={() => window.dispatchEvent(new CustomEvent(COLLAPSE_EVENT, { detail: true }))}
          >
            <ChevronsDownUp className="h-4 w-4" />
            {t("Tout réduire")}
          </button>
          <button
            type="button"
            className="btn-outline"
            onClick={() => window.dispatchEvent(new CustomEvent(COLLAPSE_EVENT, { detail: false }))}
          >
            <ChevronsUpDown className="h-4 w-4" />
            {t("Tout développer")}
          </button>
        </div>
      </header>

      <TransitionCard />

      {Board ? <Board data={data} /> : null}

      <RoleActions role={user.role} />
    </div>
  );
}
