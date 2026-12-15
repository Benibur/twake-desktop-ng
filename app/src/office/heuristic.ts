// D2 bis (docs/arbitrages.md): after an online → local switch, was the document changed on the server by someone
// else, or only by the final save of OUR OWN OnlyOffice session?
//
// TEMPORARY HEURISTIC, isolated here on purpose. The platform gives no reliable answer today: the Document Server
// notices our departure only at its socket.io ping timeout (16 to 41 s), then saves the session 5 s later; all its
// versions have the same author (uploadedBy.slug = onlyoffice-server). The prototype's rule is kept:
//   - wait (up to SETTLE_MS after the cut) for that final save, so that our upload does not race it;
//   - a version written by OnlyOffice while we were ALONE in the session (participants seen at the cut) holds only
//     changes we had sent before the cut: all of them are in our local copy → not a divergence;
//   - anything else that changed the revision → divergence (conflict copy, nothing lost).
// Known flaw: another user who opens the document in OnlyOffice during our absence and saves is also
// "onlyoffice-server": their edit would be replaced (kept in the version history). To be replaced by the
// session API (docs/specs/api-sessions-onlyoffice.md: GET /office/:id/session, POST …/close, PUT ?OfficeSession=).
import { OO_SERVER_SLUG } from './platform';
import type { FileMeta } from './platform';

export const SETTLE_MS = 55000;

export interface ReturnContext {
  /** Last revision seen while editing online (switched), or the revision the local edit started from (cold). */
  baseRev: string;
  /** Online → local switch: time of the cut and whether we were the only participant then. */
  switched: boolean;
  cutAt: number | null;
  aloneAtCut: boolean | null;
}

export type ServerChange = 'unchanged' | 'own-session-save' | 'modified-by-others';

/** Pure decision (unit-tested). `current` = file metadata after the settle wait. */
export function classifyServerChange(ctx: ReturnContext, current: Pick<FileMeta, 'rev' | 'uploadedBy'>): { change: ServerChange; uploadBase: string } {
  if (current.rev === ctx.baseRev) return { change: 'unchanged', uploadBase: ctx.baseRev };
  const byOnlyOffice = current.uploadedBy?.slug === OO_SERVER_SLUG;
  if (ctx.switched && byOnlyOffice && ctx.aloneAtCut === true) return { change: 'own-session-save', uploadBase: current.rev };
  return { change: 'modified-by-others', uploadBase: ctx.baseRev };
}

export interface SettleDeps {
  meta(): Promise<FileMeta>;
  /** Reading the file makes the platform force-save an OnlyOffice session still open on it. */
  forceSaveRead(): Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (e: string, d?: Record<string, unknown>) => void;
  settleMs?: number;
}

/** Waits for the final save of our own session (switch only), then classifies. */
export async function settleAndClassify(ctx: ReturnContext, d: SettleDeps) {
  const now = d.now ?? Date.now, sleep = d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const t0 = now();
  if (ctx.switched) { try { await d.forceSaveRead(); } catch (e) { d.log?.('force-save-read-failed', { error: String(e) }); } }
  let cur = await d.meta();
  const settleUntil = ctx.switched && ctx.cutAt ? ctx.cutAt + (d.settleMs ?? SETTLE_MS) : 0;
  let finalSaveSeen = false;
  if (now() < settleUntil) {
    const startRev = cur.rev;
    d.log?.('settle-wait', { maxMs: settleUntil - now(), startRev });
    while (now() < settleUntil) {
      await sleep(1000);
      cur = await d.meta();
      if (cur.rev !== startRev) { finalSaveSeen = true; break; }
    }
  }
  const c = classifyServerChange(ctx, cur);
  d.log?.('return-decision', { ...c, baseRev: ctx.baseRev, current: cur.rev, uploadedBy: cur.uploadedBy, aloneAtCut: ctx.aloneAtCut, finalSaveSeen, waitedMs: now() - t0 });
  return { ...c, current: cur, waitedMs: now() - t0 };
}
