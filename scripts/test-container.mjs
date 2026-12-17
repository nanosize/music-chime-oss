import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const url = process.env.CHIME_URL || 'http://127.0.0.1:3000';
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const host = await browser.newPage();
  const child = await browser.newPage();
  const errors = [];
  for (const page of [host, child]) {
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        const result = start.apply(this, args);
        if (Math.abs(this.buffer?.duration - 1.08) < 0.01) {
          this.addEventListener('ended', () => { window.chimeEnded = true; }, { once: true });
        }
        return result;
      };
    });
  }
  await host.goto(url, { waitUntil: 'domcontentloaded' });
  await host.click('#scheduleOpen');
  await host.click('#tab-speaker');
  await host.getByRole('button', { name: 'スピーカー連携を有効にする' }).click();
  await host.waitForFunction(() => Boolean(document.querySelector('#speakerInviteUrl')?.value));
  await child.goto(await host.inputValue('#speakerInviteUrl'), { waitUntil: 'domcontentloaded' });
  await child.locator('.speaker-connect-button').click();
  await host.getByText('接続中の子機 1 台').waitFor();
  await child.getByText('チャイム待機中', { exact: true }).waitFor();
  await host.click('#tab-library');
  await host.getByRole('button', { name: '標準チャイムを試聴' }).click();
  await Promise.all([host, child].map(page => page.waitForFunction(() => window.chimeEnded)));
  assert.deepEqual(errors, []);
  console.log('Host and speaker both completed the chime.');
} finally {
  await browser.close();
}
