// Hosts of a Twake space (lot 8, ADR 018): the space itself (`alice.twake.app`, the API) and one sub-domain per
// application. Twake spaces and the test stack use "flat" sub-domains: `alice-drive.twake.app`. Pure functions,
// unit-tested (tests/unit/apps.test.ts).

export interface SpaceHosts {
  /** https://alice.twake.app (no trailing slash). */
  origin: string;
  /** alice.twake.app (with :port when there is one). */
  host: string;
  /** First label of the space host: "alice". */
  first: string;
  /** Rest of the space host: "twake.app" (with :port). */
  rest: string;
}

export function spaceHosts(accountUrl: string): SpaceHosts {
  const u = new URL(accountUrl);
  const [first, ...rest] = u.hostname.split('.');
  const port = u.port ? `:${u.port}` : '';
  return { origin: `${u.protocol}//${u.host}`, host: u.host, first, rest: rest.join('.') + port };
}

/** Web address of an application of the space: https://alice-drive.twake.app/ */
export function appUrl(s: SpaceHosts, slug: string): string {
  return `https://${s.first}-${slug}.${s.rest}/`;
}

/** The application a host belongs to: its slug, '' for the space host itself, null for any other host. */
export function slugOfHost(s: SpaceHosts, host: string): string | null {
  if (host === s.host) return '';
  const suffix = `.${s.rest}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (label.includes('.') || !label.startsWith(`${s.first}-`)) return null;
  const slug = label.slice(s.first.length + 1);
  return /^[a-z0-9-]+$/.test(slug) ? slug : null;
}

export function slugOfUrl(s: SpaceHosts, url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? slugOfHost(s, u.host) : null;
  } catch { return null; }
}

/** Where a navigation of an application window goes (ADR 018, applications-pwa.md § 3.4):
 *  - same: stays in this window (same application, or the space's own pages: login, consent);
 *  - app: another application of the space, in its own window;
 *  - external: the default browser (or mail client…), never in our window. */
export type NavTarget = { kind: 'same' } | { kind: 'app'; slug: string } | { kind: 'external' };

export function classifyNavigation(s: SpaceHosts, fromSlug: string, url: string): NavTarget {
  if (/^(about:blank|data:|blob:)/.test(url)) return { kind: 'same' };
  const slug = slugOfUrl(s, url);
  if (slug === null) return { kind: 'external' };
  if (slug === '' || slug === fromSlug) return { kind: 'same' };
  return { kind: 'app', slug };
}

/** Drive route that opens a document in the web office editor (`#/onlyoffice/<file id>`), or null. Creation
 *  routes (`/onlyoffice/create/…`) are left to Drive. */
export function officeFileIdOf(url: string): string | null {
  const hash = url.split('#')[1] ?? '';
  const m = /^\/?onlyoffice\/([^/?#]+)/.exec(hash);
  return m && m[1] !== 'create' ? decodeURIComponent(m[1]) : null;
}

/** Hosts whose requests are dropped in our windows: error reports of the Twake web apps (Sentry of Cozy Cloud,
 *  Ben's decision of 2026-12-15). */
export const BLOCKED_HOSTS = ['errors.cozycloud.cc'];
export const isBlockedHost = (host: string) => BLOCKED_HOSTS.includes(host);
