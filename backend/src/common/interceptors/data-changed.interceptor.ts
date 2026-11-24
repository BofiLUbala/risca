import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { RealtimeService } from '../services/realtime.service';

/** Routes qui écrivent sans changer aucun chiffre d'un tableau de bord. */
const IGNORED = [/\/translate$/, /\/notifications\/(read-all|[^/]+\/read)$/, /\/auth\/(login|refresh|logout)$/, /\/channels\/[^/]+\/read$/];

/**
 * Tableaux de bord en temps réel : après toute écriture réussie (POST, PATCH, PUT, DELETE),
 * les écrans connectés reçoivent `dashboard:changed` et relisent leur tableau de bord.
 *
 * Le signal ne transporte aucune donnée (chaque écran relit /dashboard avec ses propres droits),
 * et il est regroupé : une rafale d'écritures ne produit qu'un signal par fenêtre de 1,5 s.
 */
@Injectable()
export class DataChangedInterceptor implements NestInterceptor {
  constructor(private realtime: RealtimeService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const method = String(req?.method ?? 'GET').toUpperCase();
    const url = String(req?.originalUrl ?? req?.url ?? '').split('?')[0];
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || IGNORED.some((r) => r.test(url))) {
      return next.handle();
    }
    return next.handle().pipe(tap({ next: () => this.realtime.signalDataChanged() }));
  }
}
