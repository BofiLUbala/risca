import { of, throwError, lastValueFrom } from 'rxjs';
import { DataChangedInterceptor } from './data-changed.interceptor';
import { RealtimeService } from '../services/realtime.service';
import { LedgerService } from '../../modules/ledger/ledger.service';

/** Tableaux de bord en temps réel : quand émettre « dashboard:changed », et le solde d'une structure. */
describe('Tableaux de bord en temps réel', () => {
  const ctx = (method: string, url: string) =>
    ({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ method, originalUrl: url }) }) }) as any;

  let realtime: { signalDataChanged: jest.Mock };
  let interceptor: DataChangedInterceptor;
  beforeEach(() => {
    realtime = { signalDataChanged: jest.fn() };
    interceptor = new DataChangedInterceptor(realtime as any);
  });

  it('signale une écriture réussie', async () => {
    await lastValueFrom(interceptor.intercept(ctx('POST', '/api/children'), { handle: () => of({ id: 'c1' }) }));
    expect(realtime.signalDataChanged).toHaveBeenCalledTimes(1);
  });

  it('ne signale ni une lecture, ni une écriture sans effet sur les chiffres', async () => {
    for (const [m, u] of [
      ['GET', '/api/dashboard'],
      ['POST', '/api/translate'],
      ['POST', '/api/notifications/read-all'],
      ['POST', '/api/auth/refresh'],
      ['POST', '/api/channels/c1/read'],
    ]) {
      await lastValueFrom(interceptor.intercept(ctx(m, u), { handle: () => of({}) }));
    }
    expect(realtime.signalDataChanged).not.toHaveBeenCalled();
  });

  it('ne signale pas une écriture refusée', async () => {
    await expect(
      lastValueFrom(interceptor.intercept(ctx('POST', '/api/children'), { handle: () => throwError(() => new Error('400')) })),
    ).rejects.toThrow('400');
    expect(realtime.signalDataChanged).not.toHaveBeenCalled();
  });

  it('regroupe une rafale d’écritures en un seul signal, sans donnée', () => {
    jest.useFakeTimers();
    const emit = jest.fn();
    const rt = new RealtimeService();
    rt.attach({ emit } as any);
    rt.signalDataChanged();
    rt.signalDataChanged();
    rt.signalDataChanged();
    expect(emit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1600);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('dashboard:changed', { at: expect.any(String) });
    jest.useRealTimers();
  });

  it('solde d’une structure : fonds général + fonds des enfants + fonds des projets', async () => {
    const aggregate = jest
      .fn()
      .mockResolvedValueOnce({ _sum: { balance: 10 } })
      .mockResolvedValueOnce({ _sum: { balance: 712.5 }, _count: { _all: 2 } })
      .mockResolvedValueOnce({ _sum: { balance: null } });
    const ledger = new LedgerService({ ledgerAccount: { aggregate } } as any);
    await expect(ledger.orphanageFunds('o1')).resolves.toEqual({
      balance: 722.5,
      currency: 'USD',
      structure: 10,
      children: 712.5,
      projects: 0,
      childAccounts: 2,
    });
    expect(aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: { kind: 'CHILD', child: { orphanageId: 'o1' } } }));
  });
});
