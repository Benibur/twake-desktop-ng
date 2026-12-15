// Drives the wizard of Twake Desktop NG running in the Ubuntu VM (started with
// --remote-debugging-port=9222, tunnelled to 127.0.0.1:$CDP_PORT) over the Chrome DevTools Protocol:
// address -> real OAuth against instance ui (password in $TDESK_UI_PASSWORD) -> location -> pin a
// folder -> finish. Run from app/ (playwright-core of @playwright/test): see tests/demo/vm-flow.sh (lives here for the playwright import).
import { chromium } from '@playwright/test';

const CDP = `http://127.0.0.1:${process.env.CDP_PORT || 8245}`;
const INSTANCE = process.env.TDESK_E2E_INSTANCE || 'ui.cozy.tdesk.dev.sonadresse.com';
const PASSWORD = process.env.TDESK_UI_PASSWORD;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = s => console.log(`-- ${s}`);

async function pageWith(browser, pred, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    for (const c of browser.contexts()) for (const p of c.pages()) if (pred(p.url())) return p;
    await sleep(250);
  }
  throw new Error('page not found');
}

if (!PASSWORD) { console.error('TDESK_UI_PASSWORD is empty'); process.exit(2); }
const browser = await chromium.connectOverCDP(CDP);
try {
  const wiz = await pageWith(browser, u => u.includes('view=wizard'));
  step('wizard');
  await wiz.getByTestId('address').fill(INSTANCE);
  await wiz.getByTestId('address-continue').click();
  const login = await pageWith(browser, u => u.includes('/auth/login'));
  step('Twake login page in the embedded view');
  await login.locator('#password').fill(PASSWORD);
  await login.locator('#login-submit').click();
  const consent = await pageWith(browser, u => u.includes('/auth/authorize'));
  const allow = consent.locator('form[action*="/auth/authorize"] button[type="submit"], button#allow, button.btn-primary').last();
  await allow.waitFor({ timeout: 15000 });
  await allow.click();
  step('authorized');
  await wiz.getByTestId('location-step').waitFor({ timeout: 20000 });
  console.log(`   mount point: ${await wiz.getByTestId('mount-point').inputValue()}`);
  await wiz.getByTestId('location-continue').click();
  await wiz.getByTestId('folder-tree').waitFor({ timeout: 120000 });
  step('folder tree from the service');
  await wiz.locator('[data-path="/Projets"] .chev').click();
  await wiz.getByTestId('pin-/Projets/Lancement 2027').check();
  await sleep(500);
  if (process.env.SHOT_HOOK) { console.log('SHOT step4'); await sleep(Number(process.env.SHOT_HOOK)); }
  await wiz.getByTestId('finish').click();
  await wiz.getByTestId('wizard-done').waitFor({ timeout: 120000 });
  step('done');
  console.log('WIZARD OK');
} finally {
  await browser.close().catch(() => {});
}
