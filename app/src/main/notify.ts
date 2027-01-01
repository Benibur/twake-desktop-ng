// The notifications of the app, on the three systems.
import { Notification } from 'electron';
import type { NotificationConstructorOptions } from 'electron';

/** Those whose click opens something. The user may come to them hours later, and Electron forgets the click of a
 *  notification that nothing holds (garbage collection). */
const waiting = new Set<Notification>();
let clickedAt = -Infinity;

/** Shows a notification: false where the system has none. `click`: what it opens. */
export function notify(options: NotificationConstructorOptions, on: { click?: () => void; show?: () => void } = {}): boolean {
  if (!Notification.isSupported()) return false;
  const n = new Notification(options), { click, show } = on;
  if (click) {
    waiting.add(n);
    n.on('click', () => { waiting.delete(n); clickedAt = Date.now(); click(); });
    // Windows also says "closed" (timedOut) when it only leaves the screen: it can still be clicked in the notification centre.
    n.on('close', e => { if (e.reason !== 'timedOut') waiting.delete(n); });
  }
  if (show) n.on('show', show);
  n.show();
  return true;
}

/** macOS: a click on a notification activates the app too, just after, in the same way as a click on its icon in the
 *  Dock. What the notification opens is enough. */
export const notificationJustClicked = () => Date.now() - clickedAt < 1000;
