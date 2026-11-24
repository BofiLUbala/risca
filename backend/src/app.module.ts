import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ServeStaticModule } from '@nestjs/serve-static';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { DataChangedInterceptor } from './common/interceptors/data-changed.interceptor';
import { MaintenanceGuard } from './common/guards/maintenance.guard';
import { resolve } from 'path';
import { PrismaModule } from './prisma/prisma.module';
import { CommonModule } from './common/common.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { AuthModule } from './modules/auth/auth.module';
import { GeoModule } from './modules/geo/geo.module';
import { UsersModule } from './modules/users/users.module';
import { ApprovalsModule } from './modules/approvals/approvals.module';
import { OrphanagesModule } from './modules/orphanages/orphanages.module';
import { ChildrenModule } from './modules/children/children.module';
import { TemplatesModule } from './modules/templates/templates.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { PostsModule } from './modules/posts/posts.module';
import { ChannelsModule } from './modules/channels/channels.module';
import { PromotionsModule } from './modules/promotions/promotions.module';
import { TransitionsModule } from './modules/transitions/transitions.module';
import { LedgerModule } from './modules/ledger/ledger.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { DisbursementsModule } from './modules/disbursements/disbursements.module';
import { ModerationModule } from './modules/moderation/moderation.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { TranslateModule } from './modules/translate/translate.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    ServeStaticModule.forRoot({
      // `resolve` accepte un dossier absolu (UPLOAD_DIR=/app/uploads) comme relatif.
      // Avec `join(cwd, UPLOAD_DIR)`, un chemin absolu devenait /app/app/uploads :
      // les fichiers étaient écrits dans /app/uploads mais cherchés ailleurs (404).
      rootPath: resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads'),
      serveRoot: '/uploads',
    }),
    PrismaModule,
    CommonModule,
    AuthModule,
    GeoModule,
    UsersModule,
    ApprovalsModule,
    OrphanagesModule,
    ChildrenModule,
    TemplatesModule,
    ProjectsModule,
    PostsModule,
    ChannelsModule,
    PromotionsModule,
    TransitionsModule,
    LedgerModule,
    PaymentsModule,
    DisbursementsModule,
    ModerationModule,
    NotificationsModule,
    UploadsModule,
    DashboardModule,
    TranslateModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Tableaux de bord en temps réel : signal « données changées » après chaque écriture réussie.
    { provide: APP_INTERCEPTOR, useClass: DataChangedInterceptor },
    // Apres l'authentification : la maintenance doit connaitre le role appelant.
    { provide: APP_GUARD, useClass: MaintenanceGuard },
  ],
})
export class AppModule {}
