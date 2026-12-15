import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';
import { readdir } from 'node:fs/promises';

test('static deployment has no recordings or speaker entry point', async () => {
  const files = await readdir('dist', { recursive: true });
  assert.ok(files.includes('sw.js'));
  assert.deepEqual(files.filter(f => /speaker\.html|\.(mp3|mp4|aac|ogg|opus|flac|wav|m4a|webm)$/i.test(f)), []);
});

test('daily chime, restricted speakers and offline refresh', { timeout: 45000 }, async t => {
  const base = '/music-chime-oss/';
  const server = await preview({ base, preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    if (/speaker-sync|\/audio\/|\.mp3/.test(req.url())) errors.push(req.url());
  });
  page.on('websocket', ws => errors.push(ws.url()));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + base, { waitUntil: 'domcontentloaded' });
  await page.locator('#clockDisplay').waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.locator('#scheduleOpen').click();
  await page.locator('#tab-speaker').click();
  await page.getByText(/専用サーバーが必要/).waitFor();

  await page.locator('#closeSchedule').click();
  await page.locator('#nextAction').click();
  await page.locator('input[type=time]').fill('08:30');
  await page.locator('.label-input').fill('朝の会');
  await page.getByRole('button', { name: '追加', exact: true }).click();
  await page.locator('.schedule-summary').filter({ hasText: '朝の会' }).waitFor();
  await page.getByRole('button', { name: '08:30を試聴' }).click();
  await page.locator('#closeSchedule').click();
  await page.context().setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#clockDisplay').waitFor();
  await page.locator('#scheduleOpen').click();
  await page.locator('.schedule-summary').filter({ hasText: '朝の会' }).waitFor();
  assert.deepEqual(errors, []);
});
