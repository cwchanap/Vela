// @vitest-environment node
// Real-browser regression check for the review card's ruby layout. WebKit
// cannot fragment rt across wrapped base lines the way Chromium can, so
// ReviewPage measures each rendered ruby region with rubyNeedsFallback and
// swaps to plain text plus a reading line when the annotation would overflow,
// misalign, or stack. jsdom has no layout engine, so this check runs the same
// predicate (imported, not reimplemented, so it cannot drift) against real
// WebKit/Chromium layout using the page's actual style block. It skips
// cleanly where Playwright browsers are not installed.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, webkit } from 'playwright';
import { rubyNeedsFallback } from '../src/features/review/ruby-layout.ts';

const scriptsDir = dirname(fileURLToPath(import.meta.url));

const KANA =
  'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん';
function kana(length) {
  let text = '';
  for (let index = 0; index < length; index += 1) text += KANA[index % KANA.length];
  return text;
}

function rubyMarkup(base, reading) {
  return `<ruby class="review__ruby"><span class="review__ruby-base">${base}</span><rt>${reading}</rt></ruby>`;
}

// Layout cases at the narrowest realistic card content width (224px inside a
// 320px viewport). `unbreakable` uses a space-free Latin reading, the shape
// that overflows WebKit's atomic rt; `stack` uses a breakable reading long
// enough to wrap into multiple rt lines above a short base.
const cases = [
  { name: 'normal', base: '短い単語', reading: 'みじかいたんご' },
  { name: 'wrap', base: kana(18), reading: kana(22) },
  { name: 'unbreakable', base: kana(6), reading: 'x'.repeat(40) },
  { name: 'stack', base: kana(6), reading: kana(24) },
];

const FALLBACK_BASE = kana(24);
const FALLBACK_READING = `ながいよみ${'x'.repeat(40)}`;

// What rubyNeedsFallback must answer per engine/region. WebKit fails all
// wrapped or over-wide ruby; Chromium fragments rt correctly and only the
// extreme fallback markup is used there by the page's length guard, which
// this fixture bypasses by construction.
const expected = {
  webkit: {
    normal: { review__word: false, review__reference: false },
    wrap: { review__word: true, review__reference: true },
    unbreakable: { review__word: true, review__reference: false },
    stack: { review__word: true, review__reference: false },
  },
  chromium: {
    normal: { review__word: false, review__reference: false },
    wrap: { review__word: false, review__reference: false },
    unbreakable: { review__word: false, review__reference: false },
    stack: { review__word: false, review__reference: false },
  },
};

const regions = ['review__word', 'review__reference'];

let quasarCss = '';
let pageCss = '';
let fixtureHtml = '';
const engines = [];

beforeAll(async () => {
  const vueSource = await readFile(join(scriptsDir, '../src/pages/ReviewPage.vue'), 'utf8');
  const styleBody = vueSource.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
  // Scoped :deep() selectors are not valid standalone CSS; unwrap them. The
  // rest of the block is plain CSS whose selectors carry no data-v attrs.
  pageCss = styleBody.replace(/:deep\(([^)]+)\)/g, '$1');

  const quasarCandidates = [
    join(scriptsDir, '../../../node_modules/quasar/dist/quasar.css'),
    join(scriptsDir, '../../node_modules/quasar/dist/quasar.css'),
  ];
  const quasarPath = quasarCandidates.find((candidate) => existsSync(candidate));
  if (quasarPath == null) throw new Error('quasar.css not found for ruby layout check');
  quasarCss = await readFile(quasarPath, 'utf8');

  const caseMarkup = cases
    .map(
      (testCase) => `<div class="case" data-case="${testCase.name}">
        <div class="review__word text-h4" lang="ja">${rubyMarkup(testCase.base, testCase.reading)}</div>
        <div class="review__reference text-body2 text-grey-7 q-mt-sm" lang="ja">${rubyMarkup(testCase.base, testCase.reading)}</div>
      </div>`,
    )
    .join('\n');
  const fallbackMarkup = `<div class="case" data-case="fallback">
        <div class="review__word text-h4" lang="ja"><span>${FALLBACK_BASE}</span><span class="review__ruby-fallback-reading text-grey-7">${FALLBACK_READING}</span></div>
        <div class="review__reference text-body2 text-grey-7 q-mt-sm" lang="ja"><span>${FALLBACK_BASE}</span><span class="review__ruby-fallback-reading text-grey-7">${FALLBACK_READING}</span></div>
      </div>`;

  fixtureHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${quasarCss}</style><style>${pageCss}</style><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif}</style></head><body>
<div class="q-page q-pa-lg"><section class="review"><div class="q-card review__card"><div class="q-card-section review__card-section text-center q-pa-lg">
${caseMarkup}
${fallbackMarkup}
</div></div></section></div></body></html>`;

  for (const [name, browserType] of [
    ['webkit', webkit],
    ['chromium', chromium],
  ]) {
    try {
      engines.push({ name, browser: await browserType.launch() });
    } catch {
      // Playwright browsers are not installed on this machine; tests skip.
    }
  }
}, 120000);

afterAll(async () => {
  await Promise.all(engines.map(({ browser }) => browser.close()));
});

describe('review ruby layout in real browsers', () => {
  for (const name of ['webkit', 'chromium']) {
    it(`reports ruby fallback need correctly in ${name}`, { timeout: 60000 }, async (context) => {
      const engine = engines.find((entry) => entry.name === name);
      if (engine == null) return context.skip('playwright browser not installed');
      const page = await engine.browser.newPage({ viewport: { width: 320, height: 800 } });
      try {
        await page.setContent(fixtureHtml);
        // Runs inside the page; globalThis keeps node-side lint happy.
        await page.evaluate(() => globalThis.document.fonts.ready);

        for (const testCase of cases) {
          for (const region of regions) {
            const needsFallback = await page
              .locator(`[data-case="${testCase.name}"] .${region}`)
              .evaluate(rubyNeedsFallback);
            expect(needsFallback, `${name} ${testCase.name} ${region}`).toBe(
              expected[name][testCase.name][region],
            );
          }
        }

        // The fallback markup itself must never overflow and must keep the
        // reading attached under the full word.
        for (const region of regions) {
          const metrics = await page
            .locator(`[data-case="fallback"] .${region}`)
            .evaluate((element) => ({
              overflows: element.scrollWidth > element.clientWidth + 1,
              hasRuby: element.querySelector('ruby') !== null,
              text: element.textContent ?? '',
            }));
          expect(metrics.overflows, `${name} fallback ${region} overflows`).toBe(false);
          expect(metrics.hasRuby, `${name} fallback ${region} has ruby`).toBe(false);
          expect(metrics.text).toContain(FALLBACK_BASE);
          expect(metrics.text).toContain(FALLBACK_READING);
        }
      } finally {
        await page.close();
      }
    });
  }
});
