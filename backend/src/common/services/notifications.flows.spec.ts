import { NotificationKind, Role } from '@prisma/client';
import { NotificationsService } from './notifications.service';
import { RealtimeService } from './realtime.service';
import { ChannelsService } from '../../modules/channels/channels.service';
import { ChildrenService } from '../../modules/children/children.service';
import { OrphanagesService } from '../../modules/orphanages/orphanages.service';
import { PostsService } from '../../modules/posts/posts.service';

/**
 * Regressions du circuit des notifications :
 *  - chaque notification creee part en direct dans la salle personnelle du destinataire ;
 *  - un message de canal arrive dans la cloche (un fil par canal) et chez les membres
 *    ajoutes apres l'ouverture de leur socket ;
 *  - un enfant ou une structure confie a un ambassadeur lui parvient (tableau de bord) et le previent.
 */

const row = (userId: string, extra: Record<string, unknown> = {}) => ({
  id: `n-${userId}`,
  userId,
  kind: NotificationKind.INFO,
  title: 't',
  body: null,
  link: null,
  createdAt: new Date(),
  ...extra,
});

function realtimeMock() {
  const emitted: Array<{ rooms: string[]; event: string; payload: any }> = [];
  const joined: Array<{ users: string[]; room: string }> = [];
  const server: any = {
    to: (rooms: string[]) => ({ emit: (event: string, payload: any) => emitted.push({ rooms, event, payload }) }),
    in: (rooms: string[]) => ({
      socketsJoin: (room: string) => joined.push({ users: rooms, room }),
      socketsLeave: jest.fn(),
    }),
  };
  const rt = new RealtimeService();
  rt.attach(server);
  return { rt, emitted, joined };
}

describe('NotificationsService : cloche en direct', () => {
  let prisma: any;
  let push: { sendToUsers: jest.Mock };
  let live: ReturnType<typeof realtimeMock>;
  let service: NotificationsService;

  beforeEach(() => {
    prisma = {
      notification: {
        create: jest.fn(({ data }) => Promise.resolve(row(data.userId, data))),
        createManyAndReturn: jest.fn(({ data }) => Promise.resolve(data.map((d: any) => row(d.userId, d)))),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    push = { sendToUsers: jest.fn().mockResolvedValue({}) };
    live = realtimeMock();
    service = new NotificationsService(prisma, push as any, live.rt);
  });

  it('notify enregistre, emet notification:new dans la salle du destinataire et pousse', async () => {
    await service.notify({ userId: 'u1', title: 'Bonjour', link: '/x' });
    expect(prisma.notification.create).toHaveBeenCalled();
    expect(live.emitted).toEqual([
      expect.objectContaining({ rooms: ['user:u1'], event: 'notification:new', payload: expect.objectContaining({ id: 'n-u1', title: 'Bonjour', link: '/x' }) }),
    ]);
    expect(push.sendToUsers).toHaveBeenCalledWith(['u1'], expect.objectContaining({ title: 'Bonjour' }));
  });

  it('notifyMany dedoublonne et emet une fois par destinataire', async () => {
    const res = await service.notifyMany(['a', 'b', 'a', ''], { title: 'Publication' });
    expect(res).toEqual({ count: 2 });
    expect(live.emitted.map((e) => e.rooms[0])).toEqual(['user:a', 'user:b']);
    expect(push.sendToUsers).toHaveBeenCalledWith(['a', 'b'], expect.anything());
  });

  it('silent : enregistre et emet en direct, sans push', async () => {
    await service.notify({ userId: 'u1', title: 'Bienvenue', silent: true });
    expect(live.emitted).toHaveLength(1);
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  it('upsertThread met a jour le fil non lu existant et cree les manquants', async () => {
    prisma.notification.findMany.mockResolvedValue([{ id: 'old-a', userId: 'a' }]);
    const res = await service.upsertThread(['a', 'b'], 'channel:c1', { title: 'Canal', body: 'Jean : salut' });
    expect(res).toEqual({ created: 1, updated: 1 });
    expect(prisma.notification.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['old-a'] } }, data: expect.objectContaining({ body: 'Jean : salut' }) }),
    );
    expect(prisma.notification.createManyAndReturn).toHaveBeenCalledWith({
      data: [expect.objectContaining({ userId: 'b', metadata: { thread: 'channel:c1' } })],
    });
    expect(live.emitted.map((e) => e.rooms[0]).sort()).toEqual(['user:a', 'user:b']);
  });

  it('le temps reel en panne ne casse pas la notification', async () => {
    const broken = new RealtimeService();
    broken.attach({ to: () => { throw new Error('down'); } } as any);
    service = new NotificationsService(prisma, push as any, broken);
    await expect(service.notify({ userId: 'u1', title: 'x' })).resolves.toBeDefined();
  });
});

describe('ChannelsService : messages vers la cloche et en direct', () => {
  const author = { id: 'auteur', role: Role.REGIONAL_MANAGER } as any;
  let prisma: any;
  let notifications: any;
  let live: ReturnType<typeof realtimeMock>;
  let service: ChannelsService;

  beforeEach(() => {
    prisma = {
      channelMember: {
        findFirst: jest.fn().mockResolvedValue({ canWrite: true }),
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([{ userId: 'auteur' }, { userId: 'amb' }, { userId: 'chef' }]),
        upsert: jest.fn().mockResolvedValue({ id: 'm1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      channel: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', name: 'Région Nord-Kivu', type: 'REGIONAL', childId: null, moderated: false, readOnlyForMembers: false }) },
      message: {
        create: jest.fn().mockResolvedValue({ id: 'msg1', channelId: 'c1', content: 'Réunion demain', author: { firstName: 'Marie', lastName: 'F' } }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      notification: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    notifications = { upsertThread: jest.fn().mockResolvedValue({}), notifyMany: jest.fn().mockResolvedValue({}) };
    live = realtimeMock();
    service = new ChannelsService(prisma, { log: jest.fn() } as any, { check: () => ({ safe: true }) } as any, notifications, live.rt);
    jest.spyOn(service, 'assertMember').mockResolvedValue({ canWrite: true } as any);
  });

  it('diffuse message:new au canal ET aux salles personnelles des membres', async () => {
    await service.send('c1', { content: 'Réunion demain' }, author);
    expect(live.emitted).toEqual([
      expect.objectContaining({ event: 'message:new', rooms: ['channel:c1', 'user:auteur', 'user:amb', 'user:chef'] }),
    ]);
  });

  it('cree le fil du canal dans la cloche des autres membres, pas de l’auteur', async () => {
    await service.send('c1', { content: 'Réunion demain' }, author);
    expect(notifications.upsertThread).toHaveBeenCalledWith(
      ['amb', 'chef'],
      'channel:c1',
      expect.objectContaining({ title: 'Région Nord-Kivu', body: 'Marie F : Réunion demain', link: '/messages?canal=c1' }),
    );
  });

  it('lire le canal marque ses notifications (fil, ajout) comme lues', async () => {
    await service.markRead('c1', { id: 'amb', role: Role.AMBASSADOR } as any);
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { userId: 'amb', read: false, metadata: { path: ['channelId'], equals: 'c1' } },
      data: { read: true },
    });
  });

  it('un membre ajoute rejoint la salle du canal et est prevenu', async () => {
    await service.addMember('c1', 'nouveau', true, { id: 'admin', role: Role.SUPER_ADMIN } as any);
    expect(live.joined).toEqual([{ users: ['user:nouveau', 'user:admin'], room: 'channel:c1' }]);
    expect(notifications.notifyMany).toHaveBeenCalledWith(['nouveau'], expect.objectContaining({ title: 'Nouveau canal de discussion' }));
  });
});

describe('Ambassadeur : enfants et structures confies', () => {
  const manager = { id: 'chef-reg', role: Role.REGIONAL_MANAGER, provinceId: 'nk' } as any;
  let prisma: any;
  let notifications: any;

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'amb', role: Role.AMBASSADOR, firstName: 'Sarah', lastName: 'K' }) },
      child: {
        findUnique: jest.fn().mockResolvedValue({ id: 'enf1', publicId: 'CD-0001', firstName: 'Amani', orphanageId: 'orph1' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'enf1' }, { id: 'enf2' }]),
      },
      childAssignment: {
        findMany: jest.fn().mockResolvedValue([{ id: 'a0', ambassadorId: 'ancien' }]),
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'a1', childId: 'enf1', ambassadorId: 'amb', active: true }),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      orphanage: { findUnique: jest.fn().mockResolvedValue({ id: 'orph1', name: 'Espoir Goma' }) },
      orphanageAmbassador: {
        upsert: jest.fn().mockResolvedValue({ id: 'l1', orphanageId: 'orph1', ambassadorId: 'amb', isPrimary: true }),
        findUnique: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn(),
        count: jest.fn().mockResolvedValue(1),
      },
      timelineEvent: { create: jest.fn() },
    };
    notifications = { notify: jest.fn().mockResolvedValue({}), notifyMany: jest.fn().mockResolvedValue({}) };
  });

  const scope = { assertCanWrite: jest.fn() } as any;
  const audit = { log: jest.fn() } as any;

  it('affecter un enfant le confie, rattache la structure et previent les deux ambassadeurs', async () => {
    const service = new ChildrenService(prisma, scope, audit, {} as any, {} as any, notifications);
    await service.assignAmbassador('enf1', 'amb', manager);
    expect(prisma.childAssignment.create).toHaveBeenCalledWith({ data: { childId: 'enf1', ambassadorId: 'amb', active: true, assignedById: 'chef-reg' } });
    expect(prisma.orphanageAmbassador.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { orphanageId: 'orph1', ambassadorId: 'amb', isPrimary: false } }));
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'amb', title: 'Nouvel enfant sous votre responsabilité', link: '/enfants/enf1', sensitive: true }),
    );
    expect(notifications.notifyMany).toHaveBeenCalledWith(['ancien'], expect.objectContaining({ title: 'Un dossier ne vous est plus confié' }));
  });

  it('changer le statut d’un enfant previent la chaine de supervision', async () => {
    prisma.child.findUnique.mockResolvedValue({ id: 'enf1', publicId: 'CD-0001', firstName: 'Amani', orphanageId: 'orph1', status: 'ACTIVE' });
    prisma.child.update = jest.fn().mockResolvedValue({ id: 'enf1', status: 'REUNIFIED' });
    notifications.supervisorsOfOrphanage = jest.fn().mockResolvedValue(['chef', 'amb']);
    const scopeWithOwner = { assertCanWrite: jest.fn(), assertAmbassadorOwnsChild: jest.fn() } as any;
    const service = new ChildrenService(prisma, scopeWithOwner, audit, {} as any, {} as any, notifications);
    await service.changeStatus('enf1', 'REUNIFIED' as any, 'Famille retrouvée', manager);
    expect(notifications.supervisorsOfOrphanage).toHaveBeenCalledWith('orph1', 'chef-reg');
    expect(notifications.notifyMany).toHaveBeenCalledWith(
      ['chef', 'amb'],
      expect.objectContaining({ title: 'Statut d’un enfant modifié', link: '/enfants/enf1', sensitive: true }),
    );
  });

  it('reaffecter le meme ambassadeur ne cree rien et ne previent pas deux fois', async () => {
    prisma.childAssignment.findMany.mockResolvedValue([{ id: 'a0', ambassadorId: 'amb' }]);
    const service = new ChildrenService(prisma, scope, audit, {} as any, {} as any, notifications);
    await service.assignAmbassador('enf1', 'amb', manager);
    expect(prisma.childAssignment.create).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('rattacher un ambassadeur principal lui confie les enfants sans ambassadeur et le previent', async () => {
    const service = new OrphanagesService(prisma, scope, audit, { onApproved: jest.fn() } as any, notifications);
    const res: any = await service.linkAmbassador('orph1', { ambassadorId: 'amb', isPrimary: true } as any, manager);
    expect(prisma.child.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orphanageId: 'orph1', assignments: { none: { active: true } } }) }),
    );
    expect(prisma.childAssignment.createMany).toHaveBeenCalledWith({
      data: [
        { childId: 'enf1', ambassadorId: 'amb', active: true, assignedById: 'chef-reg' },
        { childId: 'enf2', ambassadorId: 'amb', active: true, assignedById: 'chef-reg' },
      ],
    });
    expect(res.assignedChildren).toBe(2);
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'amb', title: 'Nouvelle structure sous votre responsabilité', link: '/enfants' }),
    );
  });

  it('un ambassadeur secondaire est prevenu sans reprendre les enfants', async () => {
    prisma.orphanageAmbassador.upsert.mockResolvedValue({ id: 'l2', isPrimary: false });
    prisma.orphanageAmbassador.count.mockResolvedValue(2);
    const service = new OrphanagesService(prisma, scope, audit, { onApproved: jest.fn() } as any, notifications);
    await service.linkAmbassador('orph1', { ambassadorId: 'amb', isPrimary: false } as any, manager);
    expect(prisma.childAssignment.createMany).not.toHaveBeenCalled();
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'amb', link: '/orphelinats/orph1' }));
  });
});

describe('PostsService : commentaire', () => {
  it('previent l’auteur de la publication, jamais celui qui commente sa propre publication', async () => {
    const prisma: any = {
      post: { findUnique: jest.fn().mockResolvedValue({ id: 'p1', authorId: 'amb', childId: null, child: null }), update: jest.fn() },
      comment: { create: jest.fn().mockResolvedValue({ id: 'c1', author: { firstName: 'Sophie', lastName: 'D' } }) },
    };
    const notifications = { notify: jest.fn() };
    const service = new PostsService(prisma, {} as any, {} as any, { check: () => ({ safe: true }) } as any, notifications as any, {} as any);
    await service.comment('p1', 'Merci pour ces nouvelles', { id: 'donor', role: Role.DONOR } as any);
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'amb', link: '/communication/p1' }));

    notifications.notify.mockClear();
    await service.comment('p1', 'Je complète', { id: 'amb', role: Role.AMBASSADOR } as any);
    expect(notifications.notify).not.toHaveBeenCalled();
  });
});
