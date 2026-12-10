/** In-memory presence: userId -> connected socket ids. */
const sockets = new Map<string, Set<string>>();

export function addSocket(userId: string, socketId: string): boolean {
  let set = sockets.get(userId);
  const wasOffline = !set || set.size === 0;
  if (!set) {
    set = new Set();
    sockets.set(userId, set);
  }
  set.add(socketId);
  return wasOffline;
}

/** Returns true when the user's last socket went away. */
export function removeSocket(userId: string, socketId: string): boolean {
  const set = sockets.get(userId);
  if (!set) return false;
  set.delete(socketId);
  background.delete(socketId);
  if (set.size > 0) return false;
  sockets.delete(userId);
  return true;
}

export function isOnline(userId: string): boolean {
  return (sockets.get(userId)?.size ?? 0) > 0;
}

/** Sockets whose app is in the background (connected, but nobody is looking at it). */
const background = new Set<string>();

/** The app reports when it moves to or from the background. */
export function setForeground(socketId: string, active: boolean): void {
  if (active) background.delete(socketId);
  else background.add(socketId);
}

/** True when the user has the app open on screen on at least one device. */
export function isForeground(userId: string): boolean {
  const set = sockets.get(userId);
  if (!set) return false;
  for (const socketId of set) if (!background.has(socketId)) return true;
  return false;
}
