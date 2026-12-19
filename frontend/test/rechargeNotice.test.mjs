import assert from 'node:assert/strict';
import test from 'node:test';
import { noticeView } from '../src/features/recharge/rechargeNotice.js';

test('a real localized notice passes through', () => {
  const view = noticeView({ variant: 'balance', language: 'hi', dir: 'ltr', text: 'आपका बैलेंस खत्म हो गया है।' });
  assert.equal(view.variant, 'balance');
  assert.deepEqual(view.localized, { text: 'आपका बैलेंस खत्म हो गया है।', dir: 'ltr', lang: 'hi' });
  assert.equal(view.dir, 'ltr');
  assert.equal(view.lang, 'hi');
});

test('hinglish maps to hi-Latn, script/region subtags canonicalised', () => {
  assert.equal(noticeView({ language: 'hinglish', text: 'Balance khatam.' }).localized.lang, 'hi-Latn');
  assert.equal(noticeView({ language: 'zh-hant', text: '餘額不足' }).localized.lang, 'zh-Hant');
  assert.equal(noticeView({ language: ' HI ', text: 'नमस्ते' }).localized.lang, 'hi');
  assert.equal(noticeView({ language: 'pt-br', text: 'Saldo acabou.' }).localized.lang, 'pt-BR');
});

test('English (any case/form) is not localized — UI copy takes over', () => {
  for (const language of ['en', 'EN', 'en-US', 'en_GB']) {
    assert.equal(noticeView({ language, text: 'Hello' }).localized, null, language);
  }
  assert.equal(noticeView({ language: 'en', dir: 'ltr', text: 'Hello' }).lang, 'en');
});

test('junk text/language never reaches React', () => {
  for (const notice of [
    { text: { x: 1 }, language: 'hi', dir: 'ltr' },
    { text: [{ x: 1 }], language: 'hi', dir: 'ltr' },
    { text: 42, language: 'hi', dir: 'ltr' },
    { text: '   ', language: 'hi', dir: 'ltr' },
    { text: 'Namaste', language: { x: 1 }, dir: { y: 2 } },
    { text: 'Namaste', language: 'hindi-language-code', dir: 'ltr' },
    { text: 'Namaste', language: 'hi"><script>', dir: 'ltr' },
    { text: 'Namaste' },
    null, undefined, 'notice', 42, [], { text: 'x', language: ['hi'] },
  ]) {
    const view = noticeView(notice);
    assert.equal(view.localized, null, JSON.stringify(notice));
    assert.ok(['ltr', 'rtl', 'auto'].includes(view.dir));
    assert.ok(view.lang === undefined || typeof view.lang === 'string');
  }
});

test('dir: valid wins, junk/missing derives from language, else auto', () => {
  assert.equal(noticeView({ language: 'ar', dir: 'sideways', text: 'مرحبا' }).localized.dir, 'rtl');
  assert.equal(noticeView({ language: 'ur', text: 'سلام' }).localized.dir, 'rtl');
  assert.equal(noticeView({ language: 'hi', dir: { x: 1 }, text: 'नमस्ते' }).localized.dir, 'ltr');
  assert.equal(noticeView({ language: 'ar', dir: 'ltr', text: 'مرحبا' }).localized.dir, 'ltr');
  assert.equal(noticeView({}).dir, 'auto');
  assert.equal(noticeView(null).dir, 'auto');
});

test('variant is whitelisted; junk reads as missing so fallbacks apply', () => {
  for (const variant of ['testing', 'google_required', 'balance', 'free']) {
    assert.equal(noticeView({ variant }).variant, variant);
  }
  for (const variant of [{ x: 1 }, 'balanc', 'TESTING', '', 42, null, undefined, ['balance']]) {
    assert.equal(noticeView({ variant }).variant, '', String(variant));
  }
});

test('localized text is capped, not unbounded', () => {
  const view = noticeView({ language: 'hi', text: 'x'.repeat(100_000) });
  assert.ok(view.localized.text.length <= 1000);
});

test('junk fuzz: view is always render-safe', () => {
  const junk = [null, undefined, 0, 42, NaN, '', 'x', 'hi', 'ar', 'en', 'hinglish', 'rtl', 'ltr', 'balance', {}, { x: 1 }, [], ['hi'], true, () => 'hi'];
  let seed = 123456789;
  const pick = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return junk[seed % junk.length]; };
  for (let i = 0; i < 3000; i += 1) {
    const view = noticeView({ variant: pick(), language: pick(), dir: pick(), text: pick() });
    assert.ok(['', 'testing', 'google_required', 'balance', 'free'].includes(view.variant));
    assert.ok(['ltr', 'rtl', 'auto'].includes(view.dir));
    assert.ok(view.lang === undefined || /^[a-z]{2,3}(-[A-Za-z]{2,8})*$/.test(view.lang));
    if (view.localized) {
      assert.equal(typeof view.localized.text, 'string');
      assert.ok(view.localized.text.trim().length > 0);
      assert.ok(['ltr', 'rtl', 'auto'].includes(view.localized.dir));
      assert.equal(typeof view.localized.lang, 'string');
    }
  }
});
