// Identity of a Twake application window in the OS: AppUserModelID on Windows (taskbar group), X11 class and desktop
// entry on Linux (src/main/window-class.ts). One per application and per account (ADR 034).
export const CLASS_PREFIX = 'app.twake.desktop.ng.';

/** Id of an application window (AppUserModelID on Windows, WM_CLASS on Linux): `app.twake.desktop.ng.<slug>` for
 *  the first account (historical slot), `app.twake.desktop.ng.<account>.<slug>` for the others (ADR 034). */
export function appWindowId(slug: string, account?: string): string {
  return `${CLASS_PREFIX}${account ? `${account}.` : ''}${slug}`;
}

/** Whether a class is one of an account's application windows (same rule as appWindowId). */
export function isAccountWindowId(id: string, account?: string): boolean {
  const rest = id.startsWith(CLASS_PREFIX) ? id.slice(CLASS_PREFIX.length) : null;
  if (rest === null) return false;
  return account ? rest.startsWith(`${account}.`) && !rest.slice(account.length + 1).includes('.') : !rest.includes('.');
}

