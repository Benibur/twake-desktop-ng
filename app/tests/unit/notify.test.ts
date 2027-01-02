// The notifications of the app: their click, whenever it comes, and what macOS makes of it.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Stand-in for Electron: as in the real one, the system does not hold the notifications of the app. */
const electron = vi.hoisted(() => {
  const seen = { supported: true, shown: [] as WeakRef<Notification>[] };
  class Notification {
    static isSupported = () => seen.supported;
    private readonly then: Record<string, (e: { reason?: string }) => void> = {};
    constructor(readonly options: { title: string }) {}
    on(event: string, then: (e: { reason?: string }) => void) { this.then[event] = then; }
    show() { seen.shown.push(new WeakRef(this)); this.then.show?.({}); }
    click() { this.then.click?.({}); }
    /** Windows gives a reason. */
    close(reason?: string) { this.then.close?.({ reason }); }
  }
  return { seen, Notification };
});
vi.mock('electron', () => electron);

import { notificationJustClicked, notify } from '../../src/main/notify';

const last = () => electron.seen.shown.at(-1)!.deref();
/** A new task (a weak reference holds its object until the end of the current one), then a garbage collection. */
async function collect() {
  setFlagsFromString('--expose_gc');
  await new Promise(resolve => setTimeout(resolve));
  (runInNewContext('gc') as () => void)();
}
afterEach(() => { vi.useRealTimers(); electron.seen.supported = true; });

describe('notifications', () => {
  it('the user comes to it long after: its click still opens what it says, then nothing holds it', async () => {
    let opened = 0;
    expect(notify({ title: 'Conflit sur « Notes.md »' }, { click: () => { opened++; } })).toBe(true);
    await collect();
    last()?.click();
    expect(opened).toBe(1);
    await collect();
    expect(last()).toBeUndefined();
  });

  it('dismissed by the user, nothing holds it; gone from the screen of Windows by itself, its click still opens what it says', async () => {
    let opened = 0;
    const notified = () => notify({ title: 'Conflit sur « Notes.md »' }, { click: () => { opened++; } });
    for (const reason of [undefined, 'userCanceled']) {
      notified();
      last()!.close(reason);
      await collect();
      expect(last()).toBeUndefined();
    }
    notified();
    last()!.close('timedOut');
    await collect();
    last()?.click();
    expect(opened).toBe(1);
  });

  it('says when it is shown, and when the system has none', () => {
    let shown = 0;
    notify({ title: 'Corbeille vidée' }, { show: () => { shown++; } });
    expect(shown).toBe(1);
    electron.seen.supported = false;
    expect(notify({ title: 'Corbeille vidée' }, { show: () => { shown++; } })).toBe(false);
    expect(shown).toBe(1);
  });

  it('macOS activates the app on the click too: known for a moment, not for a notification that opens nothing', () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(notificationJustClicked()).toBe(false);
    notify({ title: 'Compte retiré' });
    last()!.click();
    expect(notificationJustClicked()).toBe(false);
    notify({ title: 'Conflit' }, { click: () => {} });
    last()!.click();
    vi.advanceTimersByTime(40);
    expect(notificationJustClicked()).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(notificationJustClicked()).toBe(false);
  });
});
