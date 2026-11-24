import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Role, UserStatus } from '@prisma/client';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { authenticator } from 'otplib';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { MailerService } from '../../common/services/mailer.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { canInviteRole } from '../../common/hierarchy';
import { deviceLabel } from '../../common/device';
import {
  ActivateDto,
  AdminRegisterDto,
  ChangeAdminKeyDto,
  InviteDto,
  LoginDto,
  RecoverConfirmDto,
  RecoverStartDto,
  RegisterDonorDto,
  ResendActivationOtpDto,
  ResendVerifyEmailDto,
  VerifyEmailDto,
} from './dto/auth.dto';

// Au-delà de 4 échecs (donc au 5e), le compte est bloqué 3 h ; ensuite il peut réessayer.
const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 180;
const INVITATION_TTL_HOURS = 72;

// Code à usage unique d'activation, remis par e-mail.
const OTP_TTL_MINUTES = 15;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;

type OtpTarget = { id: string; email: string; firstName: string };
type OtpDelivery = { emailSent: boolean; devOtp?: string };

/** Ce que la requête de connexion dit d'elle-même : adresse IP réelle, User-Agent, appareil déclaré. */
export type LoginMeta = { ip?: string; userAgent?: string; deviceName?: string };

/** Appareil déclaré, gardé dans les métadonnées du journal pour les tentatives échouées. */
function deviceMeta(meta: LoginMeta): { device?: string } {
  return meta.deviceName ? { device: meta.deviceName } : {};
}

/** Une connexion est « en ligne » si elle n'est pas fermée et a donné signe de vie depuis 5 minutes. */
const ONLINE_MS = 5 * 60000;

/** Roles qui doivent obligatoirement activer la double authentification (section 12). */
const ADMIN_ROLES: Role[] = [Role.SUPER_ADMIN, Role.ADMIN_FINANCE, Role.MODERATOR, Role.ETHICS_AUDITOR];

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private audit: AuditService,
    private mailer: MailerService,
    private notifications: NotificationsService,
  ) {}

  private hashOtp(userId: string, otp: string): string {
    return crypto
      .createHmac('sha256', process.env.JWT_SECRET ?? 'risac-otp')
      .update(`${userId}:${otp}`)
      .digest('hex');
  }

  /**
   * Génère un code à 6 chiffres, le stocke haché (jamais en clair) puis l'envoie par e-mail.
   * Le code n'est renvoyé à l'appelant qu'en mode de test explicite (MAIL_ECHO_OTP).
   */
  private async issueActivationOtp(
    user: OtpTarget,
    purpose: 'ACTIVATION' | 'VERIFY_EMAIL',
    activationUrl?: string,
  ): Promise<OtpDelivery> {
    const otp = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        activationOtpHash: this.hashOtp(user.id, otp),
        activationOtpExpiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60000),
        activationOtpAttempts: 0,
        activationOtpSentAt: new Date(),
      },
    });

    const mail = await this.mailer.sendOtp({
      to: user.email,
      firstName: user.firstName,
      otp,
      ttlMinutes: OTP_TTL_MINUTES,
      activationUrl,
      purpose,
    });
    return { emailSent: mail.sent, ...(mail.echoed ? { devOtp: otp } : {}) };
  }

  /** Refuse un renvoi trop rapproché pour ne pas servir de relais d'envoi en masse. */
  private assertOtpCooldown(sentAt: Date | null) {
    if (sentAt && Date.now() - sentAt.getTime() < OTP_RESEND_COOLDOWN_SECONDS * 1000) {
      throw new HttpException(
        `Patientez ${OTP_RESEND_COOLDOWN_SECONDS} secondes avant de demander un nouveau code`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async assertOtpValid(
    user: {
      id: string;
      activationOtpHash: string | null;
      activationOtpExpiresAt: Date | null;
      activationOtpAttempts: number;
    },
    otp: string,
  ) {
    if (!user.activationOtpHash || !user.activationOtpExpiresAt) {
      throw new BadRequestException('Aucun code en cours, demandez un nouvel envoi');
    }
    if (user.activationOtpExpiresAt < new Date()) {
      throw new BadRequestException('Le code a expiré, demandez un nouvel envoi');
    }
    if (user.activationOtpAttempts >= OTP_MAX_ATTEMPTS) {
      throw new BadRequestException('Trop de tentatives, demandez un nouveau code');
    }

    const expected = Buffer.from(user.activationOtpHash);
    const given = Buffer.from(this.hashOtp(user.id, otp));
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      const attempts = user.activationOtpAttempts + 1;
      await this.prisma.user.update({ where: { id: user.id }, data: { activationOtpAttempts: attempts } });
      const left = OTP_MAX_ATTEMPTS - attempts;
      throw new BadRequestException(
        left > 0 ? `Code incorrect, ${left} essai(s) restant(s)` : 'Trop de tentatives, demandez un nouveau code',
      );
    }
  }

  private async issueTokens(
    user: { id: string; email: string; role: Role; tokenVersion: number },
    userAgent?: string,
    session?: { id?: string; ip?: string; deviceName?: string },
  ) {
    // Une nouvelle connexion ouvre une session ; un renouvellement de jeton reste dans la même.
    const sessionId =
      session?.id ??
      (
        await this.prisma.userSession.create({
          data: { userId: user.id, ip: session?.ip ?? null, userAgent: userAgent ?? null, deviceName: session?.deviceName ?? null },
        })
      ).id;
    const payload = { sub: user.id, email: user.email, role: user.role, tv: user.tokenVersion, sid: sessionId };

    const accessToken = await this.jwt.signAsync(payload, {
      secret: process.env.JWT_SECRET,
      expiresIn: (process.env.JWT_EXPIRES_IN || '30m') as any,
    });

    const refreshToken = crypto.randomBytes(48).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const days = parseInt((process.env.JWT_REFRESH_EXPIRES_IN || '30d').replace('d', ''), 10) || 30;

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
        userAgent: userAgent ?? null,
        sessionId,
      },
    });

    return { accessToken, refreshToken };
  }

  /**
   * Sécurité des accès (Super Admin) : qui est connecté et depuis quel appareil, combien de temps chacun est resté,
   * qui a tenté de se connecter sans y arriver, et quels comptes sont bloqués.
   */
  async securityOverview() {
    const now = new Date();
    const person = { select: { id: true, firstName: true, lastName: true, email: true, role: true, adminRank: true } };
    const clearedBefore = await this.failedAttemptsClearedBefore();
    const since24h = new Date(now.getTime() - 24 * 3600000);
    const after = (d: Date) => (clearedBefore && clearedBefore > d ? clearedBefore : d);

    const [online, recent, failureRows, locked, failures24hRows] = await Promise.all([
      this.prisma.userSession.findMany({
        where: { endedAt: null, lastSeenAt: { gte: new Date(now.getTime() - ONLINE_MS) } },
        orderBy: { startedAt: 'asc' },
        include: { user: person },
      }),
      this.prisma.userSession.findMany({ where: { hiddenAt: null }, orderBy: { startedAt: 'desc' }, take: 60, include: { user: person } }),
      this.prisma.auditLog.findMany({
        where: {
          action: { in: ['LOGIN_FAILED', 'LOGIN_BLOCKED'] },
          ...(clearedBefore ? { createdAt: { gt: clearedBefore } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
        include: { actor: person },
      }),
      this.prisma.user.findMany({
        where: { lockedUntil: { gt: now } },
        select: { id: true, firstName: true, lastName: true, email: true, role: true, adminRank: true, lockedUntil: true, failedLoginCount: true },
        orderBy: { lockedUntil: 'desc' },
      }),
      this.prisma.auditLog.findMany({
        where: { action: 'LOGIN_FAILED', createdAt: { gt: after(since24h) } },
        select: { id: true },
      }),
    ]);

    // Les lignes retirées une à une ne s'affichent plus et ne comptent plus dans le total des 24 h.
    const dismissed = new Set(
      (
        await this.prisma.securityDismissal.findMany({
          where: { auditLogId: { in: [...failureRows, ...failures24hRows].map((r) => r.id) } },
          select: { auditLogId: true },
        })
      ).map((d) => d.auditLogId),
    );
    const failures = failureRows.filter((r) => !dismissed.has(r.id)).slice(0, 100);
    const failures24h = failures24hRows.filter((r) => !dismissed.has(r.id)).length;

    const name = (u?: { firstName: string; lastName: string } | null) => (u ? `${u.firstName} ${u.lastName}`.trim() : null);
    const session = (x: (typeof online)[number]) => {
      const end = x.endedAt ?? x.lastSeenAt;
      return {
        id: x.id,
        user: { id: x.user.id, name: name(x.user), email: x.user.email, role: x.user.role, adminRank: x.user.adminRank },
        device: deviceLabel(x.deviceName, x.userAgent),
        ip: x.ip,
        startedAt: x.startedAt,
        lastSeenAt: x.lastSeenAt,
        endedAt: x.endedAt,
        durationSeconds: Math.max(0, Math.round((end.getTime() - x.startedAt.getTime()) / 1000)),
        online: !x.endedAt && now.getTime() - x.lastSeenAt.getTime() <= ONLINE_MS,
      };
    };

    return {
      generatedAt: now,
      onlineNow: online.map(session),
      recentSessions: recent.map(session),
      failedAttempts: failures.map((a) => {
        const meta = (a.metadata ?? {}) as { email?: string; attempt?: number; reason?: string; locked?: boolean; device?: string };
        return {
          id: a.id,
          at: a.createdAt,
          type: a.action === 'LOGIN_BLOCKED' ? 'BLOCKED' : 'FAILED',
          user: a.actor ? { id: a.actor.id, name: name(a.actor), email: a.actor.email, role: a.actor.role, adminRank: a.actor.adminRank } : null,
          email: a.actor?.email ?? meta.email ?? null,
          attempt: meta.attempt ?? null,
          reason: meta.reason ?? null,
          lockedAfter: !!meta.locked,
          device: deviceLabel(meta.device, a.userAgent),
          ip: a.ip,
        };
      }),
      lockedAccounts: locked.map((u) => ({
        id: u.id,
        name: name(u),
        email: u.email,
        role: u.role,
        adminRank: u.adminRank,
        failedLoginCount: u.failedLoginCount,
        lockedUntil: u.lockedUntil,
      })),
      summary: { online: online.length, failedLast24h: failures24h, locked: locked.length },
      policy: { maxAttempts: MAX_FAILED_LOGINS - 1, lockMinutes: LOCK_MINUTES },
    };
  }

  /** Date avant laquelle toutes les tentatives échouées ont été retirées de la page, s'il y en a une. */
  private async failedAttemptsClearedBefore(): Promise<Date | null> {
    const last = await this.prisma.securityDismissal.findFirst({
      where: { clearedBefore: { not: null } },
      orderBy: { clearedBefore: 'desc' },
      select: { clearedBefore: true },
    });
    return last?.clearedBefore ?? null;
  }

  /**
   * Retire de la page toutes les tentatives échouées enregistrées jusqu'ici. Le journal d'audit reste intact :
   * on note seulement la date de remise à zéro. Les comptes bloqués le restent.
   */
  async clearFailedAttempts(actor: AuthUser) {
    const now = new Date();
    const previous = await this.failedAttemptsClearedBefore();
    const count = await this.prisma.auditLog.count({
      where: { action: { in: ['LOGIN_FAILED', 'LOGIN_BLOCKED'] }, createdAt: { lte: now, ...(previous ? { gt: previous } : {}) } },
    });
    await this.prisma.securityDismissal.create({ data: { clearedBefore: now, createdById: actor.id } });
    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SECURITY_FAILED_ATTEMPTS_CLEARED',
      entityType: 'Security',
      metadata: { count, clearedBefore: now },
    });
    return { cleared: count };
  }

  /** Retire une seule tentative échouée de la page. */
  async dismissFailedAttempt(id: string, actor: AuthUser) {
    const row = await this.prisma.auditLog.findUnique({ where: { id }, select: { id: true, action: true, metadata: true, actorId: true } });
    if (!row || !['LOGIN_FAILED', 'LOGIN_BLOCKED'].includes(row.action)) throw new NotFoundException('Tentative introuvable');
    await this.prisma.securityDismissal.upsert({
      where: { auditLogId: id },
      create: { auditLogId: id, createdById: actor.id },
      update: {},
    });
    const meta = (row.metadata ?? {}) as { email?: string; reason?: string };
    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SECURITY_FAILED_ATTEMPT_DISMISSED',
      entityType: 'AuditLog',
      entityId: id,
      metadata: { userId: row.actorId, email: meta.email ?? null, reason: meta.reason ?? null },
    });
    return { success: true };
  }

  /**
   * Vide « Dernières connexions » : seules les connexions terminées ou inactives sont retirées de la liste.
   * Les connexions en cours restent affichées et personne n'est déconnecté (aucune session n'est fermée ni supprimée).
   */
  async clearSessionHistory(actor: AuthUser) {
    const now = new Date();
    const { count } = await this.prisma.userSession.updateMany({
      where: {
        hiddenAt: null,
        OR: [{ endedAt: { not: null } }, { lastSeenAt: { lt: new Date(now.getTime() - ONLINE_MS) } }],
      },
      data: { hiddenAt: now },
    });
    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SECURITY_SESSIONS_CLEARED',
      entityType: 'Security',
      metadata: { count },
    });
    return { cleared: count };
  }

  /** Retire une connexion terminée de « Dernières connexions ». Une connexion en cours ne peut pas l'être. */
  async hideSession(id: string, actor: AuthUser) {
    const s = await this.prisma.userSession.findUnique({ where: { id }, select: { id: true, userId: true, endedAt: true, lastSeenAt: true, hiddenAt: true } });
    if (!s) throw new NotFoundException('Connexion introuvable');
    const online = !s.endedAt && Date.now() - s.lastSeenAt.getTime() <= ONLINE_MS;
    if (online) throw new BadRequestException('Cette connexion est en cours : elle ne peut pas être retirée');
    if (!s.hiddenAt) await this.prisma.userSession.update({ where: { id }, data: { hiddenAt: new Date() } });
    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SECURITY_SESSION_HIDDEN',
      entityType: 'UserSession',
      entityId: id,
      metadata: { userId: s.userId },
    });
    return { success: true };
  }

  /** Délai restant avant la fin d'un blocage, en toutes lettres. */
  private lockRemaining(until: Date): string {
    const min = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));
    return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min` : `${min} min`;
  }

  /**
   * Un échec de connexion : on le compte, on le journalise (qui, quand, depuis quel appareil) et, au 5e échec
   * (donc « au-delà de 4 »), on bloque le compte 3 h. Un blocage expiré remet le compteur à zéro : la personne peut réessayer.
   */
  private async registerFailure(
    user: { id: string; role: Role; failedLoginCount: number; lockedUntil: Date | null },
    reason: string,
    meta: LoginMeta,
    message = 'Identifiants invalides',
  ): Promise<never> {
    const expired = !!user.lockedUntil && user.lockedUntil <= new Date();
    const failed = (expired ? 0 : user.failedLoginCount) + 1;
    const locked = failed >= MAX_FAILED_LOGINS;
    const lockedUntil = locked ? new Date(Date.now() + LOCK_MINUTES * 60000) : null;
    await this.prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: failed, lockedUntil } });
    await this.audit.log({
      actorId: user.id,
      actorRole: user.role,
      action: 'LOGIN_FAILED',
      entityType: 'User',
      entityId: user.id,
      metadata: { attempt: failed, reason, locked, ...deviceMeta(meta) },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    if (locked) {
      await this.audit.log({
        actorId: user.id,
        actorRole: user.role,
        action: 'ACCOUNT_LOCKED',
        entityType: 'User',
        entityId: user.id,
        metadata: { until: lockedUntil, failed },
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      throw new ForbiddenException(`Compte bloqué après ${failed} tentatives échouées. Réessayez dans ${this.lockRemaining(lockedUntil)}.`);
    }
    throw new UnauthorizedException(message);
  }

  async login(dto: LoginDto, meta: LoginMeta = {}) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } });

    if (!user || !user.passwordHash) {
      await this.audit.log({
        action: 'LOGIN_FAILED',
        entityType: 'User',
        metadata: { email: dto.email, reason: 'UNKNOWN_ACCOUNT', ...deviceMeta(meta) },
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException('Identifiants invalides');
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit.log({
        actorId: user.id,
        actorRole: user.role,
        action: 'LOGIN_BLOCKED',
        entityType: 'User',
        entityId: user.id,
        metadata: { reason: 'ACCOUNT_LOCKED', lockedUntil: user.lockedUntil, ...deviceMeta(meta) },
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      throw new ForbiddenException(`Compte bloqué après trop de tentatives. Réessayez dans ${this.lockRemaining(user.lockedUntil)}.`);
    }

    const valid = await argon2.verify(user.passwordHash, dto.password).catch(() => false);

    if (!valid) await this.registerFailure(user, 'BAD_PASSWORD', meta);

    if (user.status === UserStatus.INVITED) {
      throw new ForbiddenException(
        user.role === Role.DONOR || (user.role === Role.SUPER_ADMIN && !user.invitationToken)
          ? 'Adresse e-mail non confirmée : saisissez le code reçu par e-mail'
          : 'Compte non activé, utilisez le lien et le code reçus par e-mail',
      );
    }
    if (user.status === UserStatus.BLOCKED) throw new ForbiddenException('Compte bloque');
    if (user.status === UserStatus.SUSPENDED) throw new ForbiddenException('Compte suspendu');
    if (user.status === UserStatus.FROZEN) throw new ForbiddenException('Compte gele par la gouvernance');

    // Le Super Admin présente, en plus du mot de passe, la clé qu'il a choisie à la création du compte.
    if (user.role === Role.SUPER_ADMIN && user.adminKeyHash) {
      const given = this.cleanKey(dto.adminKey);
      if (!given) return { adminKeyRequired: true };
      const keyOk = await argon2.verify(user.adminKeyHash, given).catch(() => false);
      if (!keyOk) await this.registerFailure(user, 'BAD_ADMIN_KEY', meta);
    }

    if (user.twoFactorEnabled) {
      if (!dto.totp) {
        return { twoFactorRequired: true };
      }
      const ok = authenticator.verify({ token: dto.totp, secret: user.twoFactorSecret });
      if (!ok) await this.registerFailure(user, 'BAD_TOTP', meta, 'Code de double authentification invalide');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });

    const tokens = await this.issueTokens(user, meta.userAgent, { ip: meta.ip, deviceName: meta.deviceName });

    await this.audit.log({
      actorId: user.id,
      actorRole: user.role,
      action: 'LOGIN_SUCCESS',
      entityType: 'User',
      entityId: user.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return { ...tokens, user: await this.me(user.id) };
  }

  /** Un responsable n'invite que ses subordonnés, dans son propre périmètre (pays, province ou orphelinat). */
  private assertCanInvite(inviter: AuthUser, dto: { role: Role; countryId?: string; provinceId?: string; orphanageId?: string }) {
    if (!canInviteRole(inviter.role as Role, dto.role)) {
      throw new ForbiddenException('Votre rôle ne vous permet pas d’inviter ce type de compte');
    }
    if (inviter.role === Role.SUPER_ADMIN) return;
    const out = 'Ce compte est hors de votre périmètre';
    if (inviter.role === Role.NATIONAL_MANAGER && dto.countryId !== inviter.countryId) throw new ForbiddenException(out);
    if (inviter.role === Role.REGIONAL_MANAGER && (dto.provinceId !== inviter.provinceId || (dto.countryId && dto.countryId !== inviter.countryId))) {
      throw new ForbiddenException(out);
    }
    if (inviter.role === Role.ORPHANAGE_DIRECTOR && dto.orphanageId !== inviter.orphanageId) throw new ForbiddenException(out);
  }

  async invite(dto: InviteDto, inviter: AuthUser) {
    this.assertCanInvite(inviter, dto);
    // Seul le Super Admin n°1 invite un Super Admin (n°2 ou n°3) ; trois au maximum.
    if (dto.role === Role.SUPER_ADMIN) this.assertPrimaryAdmin(inviter);
    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw new BadRequestException('Un compte existe déjà avec cette adresse');

    if (dto.role === Role.ORPHANAGE_DIRECTOR && !dto.orphanageId) {
      throw new BadRequestException('Un chef d’orphelinat doit être rattaché à un orphelinat');
    }
    if (dto.role === Role.ORPHANAGE_STAFF && (!dto.orphanageId || !dto.staffFunction)) {
      throw new BadRequestException('Le personnel doit avoir un orphelinat et une fonction');
    }
    if (dto.role === Role.NATIONAL_MANAGER && !dto.countryId) {
      throw new BadRequestException('Un responsable national doit avoir un pays');
    }
    if ((dto.role === Role.REGIONAL_MANAGER || dto.role === Role.FIELD_AGENT) && !dto.provinceId) {
      throw new BadRequestException('Ce rôle doit être rattaché à une province');
    }

    const token = crypto.randomBytes(32).toString('hex');

    let adminRank: number | null = null;
    if (dto.role === Role.SUPER_ADMIN) {
      const used = new Set(
        (await this.prisma.user.findMany({ where: { role: Role.SUPER_ADMIN }, select: { adminRank: true } })).map((a) => a.adminRank),
      );
      adminRank = [2, 3].find((r) => !used.has(r)) ?? null;
      if (!adminRank) {
        throw new BadRequestException('Il y a déjà trois Super Admin : le maximum est atteint');
      }
    }

    const user = await this.prisma.user.create({
      data: {
        email,
        firstName: dto.firstName,
        lastName: dto.lastName,
        role: dto.role,
        adminRank,
        status: UserStatus.INVITED,
        countryId: dto.countryId ?? null,
        provinceId: dto.provinceId ?? null,
        orphanageId: dto.orphanageId ?? null,
        staffFunction: dto.staffFunction ?? null,
        managerId: dto.managerId ?? inviter.id,
        organizationName: dto.organizationName ?? null,
        invitationToken: token,
        invitationExpiresAt: new Date(Date.now() + INVITATION_TTL_HOURS * 3600000),
        invitedById: inviter.id,
      },
    });

    await this.audit.log({
      actorId: inviter.id,
      actorRole: inviter.role,
      action: 'USER_INVITED',
      entityType: 'User',
      entityId: user.id,
      metadata: { role: dto.role, email },
    });

    const activationUrl = `${process.env.APP_WEB_URL}/activate?token=${token}`;
    const delivery = await this.issueActivationOtp(user, 'ACTIVATION', activationUrl);
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      activationUrl,
      expiresAt: user.invitationExpiresAt,
      ...delivery,
    };
  }

  async resendInvitation(userId: string, actor: AuthUser) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    this.assertCanInvite(actor, { role: user.role, countryId: user.countryId ?? undefined, provinceId: user.provinceId ?? undefined, orphanageId: user.orphanageId ?? undefined });
    if (user.status !== UserStatus.INVITED) throw new BadRequestException('Ce compte est déjà activé');

    const token = crypto.randomBytes(32).toString('hex');
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        invitationToken: token,
        invitationExpiresAt: new Date(Date.now() + INVITATION_TTL_HOURS * 3600000),
      },
    });

    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'INVITATION_RESENT',
      entityType: 'User',
      entityId: userId,
    });

    const activationUrl = `${process.env.APP_WEB_URL}/activate?token=${token}`;
    const delivery = await this.issueActivationOtp(user, 'ACTIVATION', activationUrl);
    return { activationUrl, ...delivery };
  }

  /** Renvoie un nouveau code à partir du lien d'activation (page d'activation, sans connexion). */
  async resendActivationOtp(dto: ResendActivationOtpDto) {
    const user = await this.prisma.user.findUnique({ where: { invitationToken: dto.token } });
    if (!user || user.status !== UserStatus.INVITED) throw new BadRequestException('Lien d’activation invalide');
    if (!user.invitationExpiresAt || user.invitationExpiresAt < new Date()) {
      throw new BadRequestException('Lien d’activation expiré, demandez un nouvel envoi');
    }
    this.assertOtpCooldown(user.activationOtpSentAt);
    return this.issueActivationOtp(
      user,
      'ACTIVATION',
      `${process.env.APP_WEB_URL}/activate?token=${dto.token}`,
    );
  }

  async activate(dto: ActivateDto) {
    const user = await this.prisma.user.findUnique({ where: { invitationToken: dto.token } });
    if (!user) throw new BadRequestException('Lien d’activation invalide');
    if (!user.invitationExpiresAt || user.invitationExpiresAt < new Date()) {
      throw new BadRequestException('Lien d’activation expire, demandez un nouvel envoi');
    }
    // Un Super Admin choisit, à l'activation, son mot de passe (12 caractères) et sa clé administrateur (16).
    let adminKeyHash: string | undefined;
    if (user.role === Role.SUPER_ADMIN) {
      const key = this.cleanKey(dto.adminKey);
      if (key.length < 16) throw new BadRequestException('La clé administrateur doit contenir au moins 16 caractères');
      if (dto.password.length < 12) {
        throw new BadRequestException('Le mot de passe d’un Super Admin doit contenir au moins 12 caractères');
      }
      adminKeyHash = await argon2.hash(key);
    }

    await this.assertOtpValid(user, dto.otp);

    const passwordHash = await argon2.hash(dto.password);

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        ...(adminKeyHash ? { adminKeyHash } : {}),
        status: UserStatus.ACTIVE,
        invitationToken: null,
        invitationExpiresAt: null,
        activationOtpHash: null,
        activationOtpExpiresAt: null,
        activationOtpAttempts: 0,
      },
    });

    await this.audit.log({
      actorId: user.id,
      actorRole: user.role,
      action: 'ACCOUNT_ACTIVATED',
      entityType: 'User',
      entityId: user.id,
    });

    // La personne qui a invite apprend que le compte est actif : elle peut alors lui confier
    // des enfants, une structure ou un canal. Le nouveau compte trouve un mot d'accueil dans sa cloche.
    await this.notifications.notify({
      userId: user.id,
      title: 'Bienvenue sur RISAC',
      body: 'Votre compte est actif. Vos notifications apparaîtront ici.',
      link: '/tableau-de-bord',
      silent: true,
      metadata: { type: 'ACCOUNT_ACTIVATED' },
    });
    if (user.invitedById && user.invitedById !== user.id) {
      await this.notifications.notify({
        userId: user.invitedById,
        title: 'Invitation acceptée',
        body: `${user.firstName} ${user.lastName} a activé son compte (${user.role}).`,
        link: '/utilisateurs',
        metadata: { userId: user.id, type: 'INVITATION_ACCEPTED' },
      });
    }

    const tokens = await this.issueTokens(updated);
    return {
      ...tokens,
      user: await this.me(user.id),
      twoFactorRequired: ADMIN_ROLES.includes(user.role),
    };
  }

  /** Compare deux secrets en temps constant, sans révéler leur longueur. */
  private sameSecret(given: string | undefined, expected: string): boolean {
    const a = crypto.createHash('sha256').update(given ?? '').digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
  }

  /** Une clé collée avec des espaces ou des guillemets ne doit pas devenir invalide pour autant. */
  private cleanKey(value: string | undefined): string {
    return (value ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
  }

  /**
   * État de l'installation, public, sans aucun secret.
   * - creationOpen : aucun Super Admin n'existe, OU l'unique Super Admin n'a pas encore choisi sa
   *   clé (compte de démonstration du jeu de données) : il peut alors être repris une seule fois.
   * - installKeyRequired : une clé d'installation de serveur (facultative) est exigée.
   * Dès que le Super Admin a choisi sa clé, la création est fermée définitivement.
   */
  async adminSetupStatus() {
    const admins = await this.prisma.user.findMany({
      where: { role: Role.SUPER_ADMIN },
      select: { id: true, adminKeyHash: true, status: true },
    });
    const adminExists = admins.length > 0;
    // Reprenable tant que le propriétaire n'a pas confirmé son e-mail (ou n'a pas encore de clé).
    const claimable =
      admins.length === 1 && (!admins[0].adminKeyHash || admins[0].status === UserStatus.INVITED);
    const creationOpen = !adminExists || claimable;
    return {
      adminExists,
      creationOpen,
      claimable,
      installKeyRequired: creationOpen && !!process.env.ADMIN_SETUP_KEY?.trim(),
    };
  }

  /**
   * Création du compte de l'unique Super Admin, par lui-même, avec la clé qu'il choisit.
   * - Aucun Super Admin : le compte est créé.
   * - Un Super Admin sans clé (compte de démonstration) : ce compte est repris, avec son historique.
   * - Un Super Admin avec clé : refus, il ne peut y en avoir qu'un seul.
   */
  async registerAdmin(dto: AdminRegisterDto) {
    const status = await this.adminSetupStatus();
    if (!status.creationOpen) {
      throw new ForbiddenException('Un Super Admin existe déjà : il ne peut y en avoir qu’un seul');
    }

    const installKey = process.env.ADMIN_SETUP_KEY?.trim();
    if (installKey && !this.sameSecret(this.cleanKey(dto.setupKey), installKey)) {
      await this.audit.log({
        action: 'ADMIN_REGISTER_REFUSED',
        entityType: 'User',
        metadata: { email: dto.email },
      });
      throw new ForbiddenException('Clé d’installation incorrecte');
    }

    const adminKey = this.cleanKey(dto.adminKey);
    if (adminKey.length < 16) {
      throw new BadRequestException('La clé administrateur doit contenir au moins 16 caractères');
    }

    const email = dto.email.toLowerCase();
    const passwordHash = await argon2.hash(dto.password);
    const adminKeyHash = await argon2.hash(adminKey);
    const other = await this.prisma.user.findUnique({ where: { email } });

    let user;
    if (status.claimable) {
      const existing = await this.prisma.user.findFirstOrThrow({ where: { role: Role.SUPER_ADMIN } });
      if (other && other.id !== existing.id) {
        throw new BadRequestException('Un compte existe déjà avec cette adresse');
      }
      user = await this.prisma.user.update({
        where: { id: existing.id },
        data: {
          email,
          firstName: dto.firstName,
          lastName: dto.lastName,
          passwordHash,
          adminKeyHash,
          // L'adresse du nouveau propriétaire doit être confirmée ; les anciennes sessions sont fermées.
          status: UserStatus.INVITED,
          tokenVersion: { increment: 1 },
          // Le nouveau propriétaire doit, lui aussi, activer les notifications avant d'entrer.
          pushExempt: false,
          failedLoginCount: 0,
          lockedUntil: null,
          twoFactorEnabled: false,
          twoFactorSecret: null,
        },
      });
      await this.prisma.refreshToken.deleteMany({ where: { userId: existing.id } });
    } else {
      if (other) throw new BadRequestException('Un compte existe déjà avec cette adresse');
      try {
        user = await this.prisma.user.create({
          data: {
            email,
            passwordHash,
            adminKeyHash,
            firstName: dto.firstName,
            lastName: dto.lastName,
            role: Role.SUPER_ADMIN,
            adminRank: 1,
            // Actif seulement après confirmation de l'adresse par le code reçu.
            status: UserStatus.INVITED,
          },
        });
      } catch (e: any) {
        // L'index « un seul Super Admin » a refusé : une autre requête a gagné la course.
        if (e?.code === 'P2002') {
          throw new ForbiddenException('Un Super Admin existe déjà : il ne peut y en avoir qu’un seul');
        }
        throw e;
      }
    }

    await this.audit.log({
      actorId: user.id,
      actorRole: Role.SUPER_ADMIN,
      action: status.claimable ? 'ADMIN_CLAIMED' : 'ADMIN_REGISTERED',
      entityType: 'User',
      entityId: user.id,
    });

    const delivery = await this.issueActivationOtp(user, 'VERIFY_EMAIL');
    return { pendingVerification: true, email: user.email, ...delivery };
  }

  async registerDonor(dto: RegisterDonorDto) {
    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw new BadRequestException('Un compte existe déjà avec cette adresse');

    const user = await this.prisma.user.create({
      data: {
        email,
        passwordHash: await argon2.hash(dto.password),
        firstName: dto.firstName,
        lastName: dto.lastName,
        role: Role.DONOR,
        // Le compte n'est actif qu'après confirmation de l'adresse par le code reçu.
        status: UserStatus.INVITED,
        countryId: dto.countryId ?? null,
        locale: dto.locale ?? 'fr',
      },
    });

    await this.audit.log({
      actorId: user.id,
      actorRole: Role.DONOR,
      action: 'DONOR_REGISTERED',
      entityType: 'User',
      entityId: user.id,
    });

    const delivery = await this.issueActivationOtp(user, 'VERIFY_EMAIL');
    return { pendingVerification: true, email: user.email, ...delivery };
  }

  /** Confirme l'adresse d'un bailleur inscrit : code correct => compte actif et connexion. */
  async verifyEmail(dto: VerifyEmailDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } });
    const selfRegistered = user?.role === Role.DONOR || user?.role === Role.SUPER_ADMIN;
    if (!user || user.status !== UserStatus.INVITED || !selfRegistered || !user.passwordHash) {
      throw new BadRequestException('Code invalide ou expiré');
    }
    await this.assertOtpValid(user, dto.otp);

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        status: UserStatus.ACTIVE,
        activationOtpHash: null,
        activationOtpExpiresAt: null,
        activationOtpAttempts: 0,
      },
    });

    await this.audit.log({
      actorId: user.id,
      actorRole: user.role,
      action: 'ACCOUNT_ACTIVATED',
      entityType: 'User',
      entityId: user.id,
      metadata: { via: 'EMAIL_OTP' },
    });

    const tokens = await this.issueTokens(updated);
    return {
      ...tokens,
      user: await this.me(user.id),
      twoFactorRequired: ADMIN_ROLES.includes(user.role),
    };
  }

  /** Réponse identique que l'adresse existe ou non, pour ne pas révéler les comptes. */
  async resendVerifyEmail(dto: ResendVerifyEmailDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } });
    const selfRegistered = user?.role === Role.DONOR || user?.role === Role.SUPER_ADMIN;
    if (user && user.status === UserStatus.INVITED && selfRegistered && user.passwordHash) {
      this.assertOtpCooldown(user.activationOtpSentAt);
      await this.issueActivationOtp(user, 'VERIFY_EMAIL');
    }
    return { ok: true };
  }

  async refresh(refreshToken: string) {
    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const row = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!row || row.revokedAt || row.expiresAt < new Date()) {
      throw new UnauthorizedException('Jeton de rafraichissement invalide');
    }

    await this.prisma.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
    const open = row.sessionId
      ? await this.prisma.userSession.findFirst({ where: { id: row.sessionId, endedAt: null }, select: { id: true } })
      : null;
    const tokens = await this.issueTokens(row.user, row.userAgent ?? undefined, open ? { id: open.id } : undefined);
    return { ...tokens, user: await this.me(row.userId) };
  }

  async logout(userId: string, refreshToken?: string) {
    if (refreshToken) {
      const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
      const row = await this.prisma.refreshToken.findFirst({ where: { tokenHash, userId }, select: { sessionId: true } });
      if (row?.sessionId) await this.prisma.userSession.updateMany({ where: { id: row.sessionId, endedAt: null }, data: { endedAt: new Date() } });
      await this.prisma.refreshToken.updateMany({
        where: { tokenHash, userId },
        data: { revokedAt: new Date() },
      });
    } else {
      await this.prisma.userSession.updateMany({ where: { userId, endedAt: null }, data: { endedAt: new Date() } });
      await this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return { success: true };
  }

  /** Forcer la deconnexion d un utilisateur (Super Admin, section 11). */
  async forceLogout(userId: string, actor: AuthUser) {
    await this.assertCanActOnAdmin(userId, actor);
    await this.prisma.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } });
    await this.prisma.userSession.updateMany({ where: { userId, endedAt: null }, data: { endedAt: new Date() } });
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'FORCE_LOGOUT',
      entityType: 'User',
      entityId: userId,
    });
    return { success: true };
  }

  async start2fa(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    const secret = authenticator.generateSecret();
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorSecret: secret } });
    const otpauth = authenticator.keyuri(user.email, 'RISAC', secret);
    return { secret, otpauth };
  }

  async enable2fa(userId: string, totp: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user.twoFactorSecret) throw new BadRequestException('Commencez par generer un secret');
    if (!authenticator.verify({ token: totp, secret: user.twoFactorSecret })) {
      throw new BadRequestException('Code invalide');
    }
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: true } });
    await this.audit.log({
      actorId: userId,
      actorRole: user.role,
      action: '2FA_ENABLED',
      entityType: 'User',
      entityId: userId,
    });
    return { enabled: true };
  }

  async disable2fa(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (ADMIN_ROLES.includes(user.role)) {
      throw new ForbiddenException('La double authentification est obligatoire pour ce rôle');
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { twoFactorEnabled: false, twoFactorSecret: null },
    });
    return { enabled: false };
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    const ok = await argon2.verify(user.passwordHash, currentPassword).catch(() => false);
    if (!ok) throw new BadRequestException('Mot de passe actuel incorrect');

    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: await argon2.hash(newPassword), tokenVersion: { increment: 1 } },
    });
    await this.audit.log({
      actorId: userId,
      actorRole: user.role,
      action: 'PASSWORD_CHANGED',
      entityType: 'User',
      entityId: userId,
    });
    return { success: true };
  }

  // ───────────── Super Admin n°1 / n°2 / n°3 ─────────────

  /** Seul le Super Admin n°1 invite, réinitialise, débloque et suspend les autres Super Admin. */
  private assertPrimaryAdmin(actor: AuthUser) {
    if (actor.role !== Role.SUPER_ADMIN || actor.adminRank !== 1) {
      throw new ForbiddenException('Réservé au Super Admin n°1');
    }
  }

  /**
   * Une action sur un autre Super Admin (déconnexion forcée, blocage, gel...) revient au n°1, et personne
   * ne peut agir sur le n°1. Un Super Admin peut en revanche toujours agir sur lui-même.
   */
  async assertCanActOnAdmin(targetId: string, actor: AuthUser) {
    const target = await this.prisma.user.findUnique({ where: { id: targetId }, select: { id: true, role: true, adminRank: true } });
    if (!target || target.role !== Role.SUPER_ADMIN || target.id === actor.id) return;
    if (target.adminRank === 1) throw new ForbiddenException('Le Super Admin n°1 ne peut pas être modifié par un autre compte');
    this.assertPrimaryAdmin(actor);
  }

  /** Ce que la page d'activation doit savoir du lien : un Super Admin y choisit aussi sa clé. */
  async activationInfo(token: string) {
    const user = await this.prisma.user.findUnique({ where: { invitationToken: token } });
    if (!user || user.status !== UserStatus.INVITED || !user.invitationExpiresAt || user.invitationExpiresAt < new Date()) {
      throw new BadRequestException('Lien d’activation invalide ou expiré');
    }
    return { firstName: user.firstName, role: user.role, adminRank: user.adminRank, needsAdminKey: user.role === Role.SUPER_ADMIN };
  }

  /**
   * Identifiants perdus d'un Super Admin n°2 ou n°3 : le n°1 efface son mot de passe et sa clé et lui
   * renvoie un lien d'activation avec un nouveau code. Le compte choisit alors de nouveaux identifiants.
   */
  async resetAdminCredentials(targetId: string, actor: AuthUser) {
    this.assertPrimaryAdmin(actor);
    const target = await this.prisma.user.findUnique({ where: { id: targetId } });
    if (!target || target.role !== Role.SUPER_ADMIN) throw new NotFoundException('Super Admin introuvable');
    if (target.id === actor.id || target.adminRank === 1) {
      throw new ForbiddenException('Le Super Admin n°1 récupère son accès avec la clé d’installation du serveur');
    }

    const token = crypto.randomBytes(32).toString('hex');
    const user = await this.prisma.user.update({
      where: { id: target.id },
      data: {
        passwordHash: null,
        adminKeyHash: null,
        twoFactorEnabled: false,
        twoFactorSecret: null,
        status: UserStatus.INVITED,
        tokenVersion: { increment: 1 },
        failedLoginCount: 0,
        lockedUntil: null,
        invitationToken: token,
        invitationExpiresAt: new Date(Date.now() + INVITATION_TTL_HOURS * 3600000),
      },
    });
    await this.prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ADMIN_CREDENTIALS_RESET',
      entityType: 'User',
      entityId: user.id,
      metadata: { adminRank: user.adminRank },
    });

    const activationUrl = `${process.env.APP_WEB_URL}/activate?token=${token}`;
    const delivery = await this.issueActivationOtp(user, 'ACTIVATION', activationUrl);
    return { id: user.id, email: user.email, activationUrl, expiresAt: user.invitationExpiresAt, ...delivery };
  }

  /** Débloque un Super Admin n°2 ou n°3 : fin du verrouillage après échecs, et remise en service s'il était suspendu. */
  async unlockAdmin(targetId: string, actor: AuthUser) {
    this.assertPrimaryAdmin(actor);
    const target = await this.prisma.user.findUnique({ where: { id: targetId } });
    if (!target || target.role !== Role.SUPER_ADMIN) throw new NotFoundException('Super Admin introuvable');
    if (target.adminRank === 1) throw new ForbiddenException('Le Super Admin n°1 ne peut pas être modifié par un autre compte');

    const reactivate = ([UserStatus.SUSPENDED, UserStatus.BLOCKED, UserStatus.FROZEN] as UserStatus[]).includes(target.status);
    const updated = await this.prisma.user.update({
      where: { id: target.id },
      data: { failedLoginCount: 0, lockedUntil: null, ...(reactivate ? { status: UserStatus.ACTIVE } : {}) },
      select: { id: true, status: true, failedLoginCount: true },
    });
    await this.audit.log({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ADMIN_UNLOCKED',
      entityType: 'User',
      entityId: target.id,
      metadata: { from: target.status, reactivated: reactivate },
    });
    return updated;
  }

  /** Changement volontaire de la clé administrateur : mot de passe et clé actuels exigés. */
  async changeAdminKey(actor: AuthUser, dto: ChangeAdminKeyDto) {
    if (actor.role !== Role.SUPER_ADMIN) throw new ForbiddenException('Réservé aux Super Admin');
    const user = await this.prisma.user.findUnique({ where: { id: actor.id } });
    const passOk = !!user?.passwordHash && (await argon2.verify(user.passwordHash, dto.currentPassword).catch(() => false));
    const keyOk = !!user?.adminKeyHash && (await argon2.verify(user.adminKeyHash, this.cleanKey(dto.currentKey)).catch(() => false));
    if (!user || !passOk || !keyOk) throw new BadRequestException('Mot de passe ou clé actuels incorrects');

    const newKey = this.cleanKey(dto.newKey);
    if (newKey.length < 16) throw new BadRequestException('La nouvelle clé administrateur doit contenir au moins 16 caractères');
    await this.prisma.user.update({ where: { id: user.id }, data: { adminKeyHash: await argon2.hash(newKey) } });
    await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'ADMIN_KEY_CHANGED', entityType: 'User', entityId: actor.id });
    return { success: true };
  }

  /** Le Super Admin n°1 est le seul à n'avoir personne au-dessus de lui : sa récupération passe par le serveur. */
  private async primaryForRecovery(email: string, setupKeyGiven: string) {
    const installKey = process.env.ADMIN_SETUP_KEY?.trim();
    if (!installKey) {
      throw new ForbiddenException('Récupération indisponible : la clé d’installation du serveur n’est pas configurée. Contactez l’hébergeur.');
    }
    if (!this.sameSecret(this.cleanKey(setupKeyGiven), installKey)) {
      await this.audit.log({ action: 'ADMIN_RECOVERY_REFUSED', entityType: 'User', metadata: { email } });
      throw new ForbiddenException('Clé d’installation incorrecte');
    }
    const user = await this.prisma.user.findFirst({ where: { email: email.toLowerCase(), role: Role.SUPER_ADMIN, adminRank: 1 } });
    if (!user) throw new BadRequestException('Aucun Super Admin n°1 avec cette adresse');
    return user;
  }

  async recoverPrimaryStart(dto: RecoverStartDto) {
    const user = await this.primaryForRecovery(dto.email, dto.setupKey);
    this.assertOtpCooldown(user.activationOtpSentAt);
    const delivery = await this.issueActivationOtp(user, 'VERIFY_EMAIL');
    await this.audit.log({ actorId: user.id, actorRole: Role.SUPER_ADMIN, action: 'ADMIN_RECOVERY_STARTED', entityType: 'User', entityId: user.id });
    return { ok: true, ...delivery };
  }

  async recoverPrimaryConfirm(dto: RecoverConfirmDto) {
    const user = await this.primaryForRecovery(dto.email, dto.setupKey);
    const key = this.cleanKey(dto.adminKey);
    if (key.length < 16) throw new BadRequestException('La clé administrateur doit contenir au moins 16 caractères');
    await this.assertOtpValid(user, dto.otp);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await argon2.hash(dto.password),
        adminKeyHash: await argon2.hash(key),
        twoFactorEnabled: false,
        twoFactorSecret: null,
        status: UserStatus.ACTIVE,
        tokenVersion: { increment: 1 },
        failedLoginCount: 0,
        lockedUntil: null,
        activationOtpHash: null,
        activationOtpExpiresAt: null,
        activationOtpAttempts: 0,
      },
    });
    await this.prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log({ actorId: user.id, actorRole: Role.SUPER_ADMIN, action: 'ADMIN_RECOVERED', entityType: 'User', entityId: user.id });
    return { ok: true };
  }

  /**
   * Un Super Admin créé avant les rangs n'en a pas encore : s'il n'existe aucun n°1, il le devient. Le rattrapage
   * du démarrage du serveur peut avoir échoué (colonne ajoutée après coup) ; sans rang, il ne pourrait pas inviter les n°2 et n°3.
   */
  private async ensurePrimaryRank(userId: string) {
    try {
      await this.prisma.$executeRaw`UPDATE "User" SET "adminRank" = 1
        WHERE "id" = ${userId} AND "role" = 'SUPER_ADMIN' AND "adminRank" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."role" = 'SUPER_ADMIN' AND u."adminRank" = 1)`;
    } catch {
      /* sans conséquence : le rang sera tenté de nouveau au prochain appel */
    }
  }

  async me(userId: string) {
    await this.ensurePrimaryRank(userId);
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        status: true,
        avatarUrl: true,
        locale: true,
        staffFunction: true,
        twoFactorEnabled: true,
        adminRank: true,
        pushExempt: true,
        organizationName: true,
        lastLoginAt: true,
        country: { select: { id: true, iso2: true, nameFr: true, nameEn: true, currency: true } },
        province: { select: { id: true, code: true, nameFr: true, nameEn: true } },
        orphanage: { select: { id: true, name: true, slug: true, labelStatus: true } },
      },
    });
  }
}
