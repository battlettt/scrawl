// Two separate browsers (separate cookies, storage and sockets) on one board.

import { expect, test, type Browser, type Page } from '@playwright/test';

const snapshot = (p: Page) => p.evaluate(() => (window as any).__scrawl.replica.doc.snapshot() as string);
const visible = (p: Page) => p.evaluate(() => (window as any).__scrawl.replica.doc.visibleShapes().length as number);
const pending = (p: Page) => p.evaluate(() => (window as any).__scrawl.replica.pendingCount() as number);
const noteTexts = (p: Page) =>
  p.evaluate(() => {
    const d = (window as any).__scrawl.replica.doc;
    return d.visibleShapes().filter((s: any) => d.get(s, 'type') === 'note').map((s: any) => d.text(s).str as string);
  });

// Each browser gets its own client address, as real users would, so the
// per-address abuse limits don't treat the whole test run as one flood.
let n = 0;
const newContext = (browser: Browser, opts = {}) =>
  browser.newContext({ ...opts, extraHTTPHeaders: { 'x-test-client-ip': `10.9.${process.pid % 250}.${++n % 250}` } });

async function open(browser: Browser, board: string) {
  const ctx = await newContext(browser, { viewport: { width: 1100, height: 760 } });
  const page = await ctx.newPage();
  await page.goto(`/b/${board}`);
  await expect(page.getByTestId('status')).toContainText('Live');
  return page;
}

async function stroke(page: Page, x: number, y: number) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(x + i * 12, y + Math.sin(i) * 25, { steps: 2 });
  await page.mouse.up();
}

const board = () => `e2e${Math.random().toString(36).slice(2, 12)}`;

test('two people draw at the same moment and both see both drawings', async ({ browser }) => {
  const id = board();
  const [alice, bob] = await Promise.all([open(browser, id), open(browser, id)]);
  await expect(alice.getByRole('list', { name: 'People on this board' }).getByRole('listitem')).toHaveCount(1);

  await Promise.all([stroke(alice, 200, 300), stroke(bob, 500, 400)]);
  await bob.keyboard.press('r');
  await alice.keyboard.press('o');
  await Promise.all([
    bob.mouse.move(300, 500).then(() => bob.mouse.down()).then(() => bob.mouse.move(420, 600, { steps: 5 })).then(() => bob.mouse.up()),
    alice.mouse.move(650, 250).then(() => alice.mouse.down()).then(() => alice.mouse.move(800, 330, { steps: 5 })).then(() => alice.mouse.up()),
  ]);

  await expect.poll(() => visible(alice)).toBe(4);
  await expect.poll(() => visible(bob)).toBe(4);
  await expect.poll(async () => (await snapshot(alice)) === (await snapshot(bob))).toBe(true);
});

test('live cursors show up for the other person', async ({ browser }) => {
  const id = board();
  const [alice, bob] = await Promise.all([open(browser, id), open(browser, id)]);
  await alice.mouse.move(400, 300);
  await alice.mouse.move(420, 310);
  await expect
    .poll(() => bob.evaluate(() => (window as any).__scrawl.state.peers.some((p: any) => typeof p.x === 'number')))
    .toBe(true);
});

test('Wi-Fi drops mid-edit: offline work merges with live work on reconnect', async ({ browser }) => {
  const id = board();
  const [alice, bob] = await Promise.all([open(browser, id), open(browser, id)]);

  // Alice puts a note on the board and both see it
  await alice.keyboard.press('n');
  await alice.mouse.click(400, 400);
  await alice.keyboard.type('plan:');
  await alice.keyboard.press('Escape');
  await expect.poll(() => noteTexts(bob)).toEqual(['plan:']);

  // Bob's Wi-Fi drops. He keeps working: types into the same note and draws.
  await bob.getByTestId('offline-toggle').check();
  await expect(bob.getByTestId('status')).toContainText('Offline');
  await bob.mouse.dblclick(420, 430);
  await bob.keyboard.press('End');
  await bob.keyboard.type(' bob offline');
  await bob.keyboard.press('Escape');
  await bob.keyboard.press('p');
  await stroke(bob, 150, 200);
  await expect(bob.getByTestId('status')).toContainText('saved here');

  // Meanwhile Alice edits the same note, live
  await alice.mouse.dblclick(420, 430);
  await alice.keyboard.press('End');
  await alice.keyboard.type(' alice live');
  await alice.keyboard.press('Escape');

  // Bob reconnects
  await bob.getByTestId('offline-toggle').uncheck();
  await expect.poll(() => pending(bob)).toBe(0);
  await expect.poll(async () => (await snapshot(alice)) === (await snapshot(bob))).toBe(true);
  const [text] = await noteTexts(alice);
  expect(text).toContain('bob offline');
  expect(text).toContain('alice live');
  expect(text.startsWith('plan:')).toBe(true);
  expect(await visible(alice)).toBe(2);
});

test('edits made offline survive closing and reopening the tab', async ({ browser }) => {
  const id = board();
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.goto(`/b/${id}`);
  await expect(page.getByTestId('status')).toContainText('Live');
  // the service worker has cached the app shell, so the page can load with no network
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect(page.getByTestId('status')).toContainText('Live');
  await ctx.setOffline(true);
  await page.getByTestId('offline-toggle').check();
  await stroke(page, 200, 200);
  await stroke(page, 300, 300);
  await expect.poll(() => pending(page)).toBe(2);
  await page.waitForTimeout(400); // let the debounced save hit localStorage
  await page.reload();
  // still offline after the reload: the edits come back from this device
  await expect.poll(() => visible(page)).toBe(2);
  await ctx.setOffline(false);
  await expect(page.getByTestId('status')).toContainText('Live', { timeout: 15_000 });
  await expect.poll(() => pending(page)).toBe(0);

  const other = await open(browser, id);
  await expect.poll(() => visible(other)).toBe(2);
});
