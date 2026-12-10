/** @usernames: 3–20 letters, digits or underscores, compared without case. */
export const HANDLE_PATTERN = /^[a-z0-9_]{3,20}$/;

const RESERVED = new Set(['admin', 'administrator', 'support', 'help', 'chatwazobia', 'wazobia', 'auntysabi', 'aunty_sabi', 'system', 'root', 'staff', 'official', 'security', 'share', 'everyone', 'here', 'null', 'undefined', 'me']);

/** The stored form of a handle typed with or without "@", or null when it is not allowed. */
export function normalizeHandle(input: string): string | null {
  const handle = input.trim().replace(/^@/, '').toLowerCase();
  if (!HANDLE_PATTERN.test(handle) || RESERVED.has(handle) || /^_|_$/.test(handle)) return null;
  return handle;
}
