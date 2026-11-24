import { Injectable, Logger } from '@nestjs/common';
import type { Server } from 'socket.io';

/**
 * Pont entre les services metier et la passerelle Socket.io (namespace /ws).
 *
 * La passerelle vit dans le module des canaux ; les services communs (dont les
 * notifications) ne peuvent pas l'importer sans dependance circulaire. Elle
 * s'enregistre donc ici a son demarrage, et tout service peut prevenir un
 * utilisateur connecte, quel que soit l'onglet ou l'appareil ouvert.
 *
 * Chaque socket authentifie rejoint la salle `user:<id>` a la connexion.
 */
@Injectable()
export class RealtimeService {
  private readonly log = new Logger(RealtimeService.name);
  private server: Server | null = null;

  attach(server: Server) {
    this.server = server;
  }

  get ready(): boolean {
    return this.server !== null;
  }

  static userRoom(userId: string) {
    return `user:${userId}`;
  }

  static channelRoom(channelId: string) {
    return `channel:${channelId}`;
  }

  /**
   * Envoie un evenement a plusieurs salles d'un coup. Socket.io dedoublonne :
   * un socket present dans plusieurs salles ciblees ne recoit l'evenement qu'une fois.
   */
  emit(rooms: string[], event: string, payload: unknown) {
    const unique = [...new Set(rooms)].filter(Boolean);
    if (!this.server || !unique.length) return;
    try {
      this.server.to(unique).emit(event, payload);
    } catch (e: any) {
      // Le temps reel ne doit jamais faire echouer l'operation metier.
      this.log.warn(`Emission ${event} impossible : ${e?.message ?? e}`);
    }
  }

  private dataChangedTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Des données ont changé : les tableaux de bord ouverts se relisent. Regroupé sur 1,5 s
   * pour qu'une rafale d'écritures ne déclenche qu'une relecture.
   */
  signalDataChanged() {
    if (!this.server || this.dataChangedTimer) return;
    this.dataChangedTimer = setTimeout(() => {
      this.dataChangedTimer = null;
      try {
        this.server?.emit('dashboard:changed', { at: new Date().toISOString() });
      } catch {
        /* sans conséquence */
      }
    }, 1500);
    this.dataChangedTimer.unref?.();
  }

  emitToUsers(userIds: string[], event: string, payload: unknown) {
    this.emit(userIds.filter(Boolean).map(RealtimeService.userRoom), event, payload);
  }

  /**
   * Fait entrer les sockets deja ouverts de ces utilisateurs dans une salle :
   * sans cela, une personne ajoutee a un canal apres sa connexion ne recoit
   * les messages de ce canal qu'au rechargement de la page.
   */
  joinUsersTo(userIds: string[], room: string) {
    if (!this.server || !userIds.length) return;
    try {
      this.server.in([...new Set(userIds)].map(RealtimeService.userRoom)).socketsJoin(room);
    } catch (e: any) {
      this.log.warn(`Ajout a la salle ${room} impossible : ${e?.message ?? e}`);
    }
  }

  leaveUsersFrom(userIds: string[], room: string) {
    if (!this.server || !userIds.length) return;
    try {
      this.server.in([...new Set(userIds)].map(RealtimeService.userRoom)).socketsLeave(room);
    } catch {
      /* sans consequence */
    }
  }
}
