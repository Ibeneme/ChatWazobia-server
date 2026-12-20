import { env } from './env';

/** People who may use the admin tools, by the email on their account (set with sign-in codes). */
const DEFAULT_ADMIN_EMAILS = ['ikennaibenemee@gmail.com', 'admin@boringthinkers.com'];

export const adminEmails = (): Set<string> =>
  new Set(
    (env.ADMIN_EMAILS ? env.ADMIN_EMAILS.split(',') : DEFAULT_ADMIN_EMAILS).map((email) => email.trim().toLowerCase()).filter(Boolean),
  );

export function isAppAdmin(user: { role?: string | null; email?: string | null }): boolean {
  if (user.role === 'admin') return true;
  return Boolean(user.email && adminEmails().has(user.email.toLowerCase()));
}
