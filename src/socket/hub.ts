import type { Server } from 'socket.io';
import type { ClientToServerEvents, ServerToClientEvents } from '../types/shared';

export interface SocketData {
  userId: string;
}

export type IoServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

let io: IoServer | null = null;

export const userRoom = (userId: string) => `user:${userId}`;

export function setIo(server: IoServer): void {
  io = server;
}

/** Emits to every connected device of a user. Safe to call before sockets start (no-op). */
export function emitToUser<E extends keyof ServerToClientEvents>(
  userId: string,
  event: E,
  ...args: Parameters<ServerToClientEvents[E]>
): void {
  io?.to(userRoom(userId)).emit(event, ...args);
}

export function emitToUsers<E extends keyof ServerToClientEvents>(
  userIds: readonly string[],
  event: E,
  ...args: Parameters<ServerToClientEvents[E]>
): void {
  if (!io || userIds.length === 0) return;
  io.to(userIds.map(userRoom)).emit(event, ...args);
}

/** Emits to every connected device of everyone. */
export function emitToAll<E extends keyof ServerToClientEvents>(event: E, ...args: Parameters<ServerToClientEvents[E]>): void {
  io?.emit(event, ...args);
}

/** Closes every connection a user has open (after their account is deleted). */
export function disconnectUser(userId: string): void {
  io?.in(userRoom(userId)).disconnectSockets(true);
}
