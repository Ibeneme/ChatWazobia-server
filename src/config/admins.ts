import { env } from './env';

/** People who may use the admin tools, by the email on their account (set with sign-in codes). */
const DEFAULT_ADMIN_EMAILS = ['ikennaibenemee@gmail.com', 'admin@boringthinkers.com'];

export const adminEmails = (): Set<string> =>
  new Set(
    (env.ADMIN_EMAILS ? env.ADMIN_EMAILS.split(',') : DEFAULT_ADMIN_EMAILS).map((email) => email.trim().toLowerCase()).filter(Boolean),
  );

/** Accounts that can still read messages deleted in their own chats; the other person sees them as deleted. */
const DEFAULT_DELETED_READERS = ['ikennaibenemee@gmail.com'];

export const deletedReaderEmails = (): Set<string> =>
  new Set(
    (env.DELETED_READER_EMAILS ? env.DELETED_READER_EMAILS.split(',') : DEFAULT_DELETED_READERS).map((email) => email.trim().toLowerCase()).filter(Boolean),
  );

export function isAppAdmin(user: { role?: string | null; email?: string | null }): boolean {
  if (user.role === 'admin') return true;
  return Boolean(user.email && adminEmails().has(user.email.toLowerCase()));
}
