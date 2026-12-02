/**
 * Cost maths, usage parsing, recharge texts and secret redaction.
 * Pure unit tests with fixed fixtures: no server, no AI calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.AI_API_KEY = 'meta-test-key-0123456789abcdef';
const { costUsd, findPrice, readUsage, isTrainingTierModel } = await import('../src/config/pricing.js');
const { RECHARGE_MESSAGES, RTL_LANGUAGES } = await import('../src/config/rechargeMessages.js');
const { rechargeMessage, detectUserLanguage } = await import('../src/services/rechargeText.js');
const { redactSecrets, maskServerSecrets } = await import('../src/lib/redact.js');
const { reasoningEffortFor } = await import('../src/services/llm.js');

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

test('pricing: Meta Muse Spark standard, cached and contributor rates', () => {
  // 1M prompt (200K cached) + 100K completion on muse-spark-1.3:
  // 800K * 1.25 + 200K * 0.15 + 100K * 4.25 = 1.0 + 0.03 + 0.425 = 1.455
  close(costUsd('muse-spark-1.3', 1_000_000, 100_000, 200_000), 1.455);
  close(costUsd('muse-spark-1.1', 1_000_000, 0, 0), 1.25);
  // Provider-prefixed and effort-suffixed ids resolve to the same row.
  assert.equal(findPrice('meta/muse-spark-1.3:low').key, 'muse-spark-1.3');
  // Contributor never gets the standard price (longest prefix wins) and vice versa.
  assert.equal(findPrice('muse-spark-1.3-contributor').key, 'muse-spark-1.3-contributor');
  close(costUsd('muse-spark-1.3-contributor', 1_000_000, 1_000_000), 0.3);
  assert.equal(isTrainingTierModel('muse-spark-1.3-contributor'), true);
  assert.equal(isTrainingTierModel('muse-spark-1.3'), false);
  // A tiny real-looking call: 3,412 prompt (1,024 cached) + 287 completion.
  close(costUsd('muse-spark-1.3', 3412, 287, 1024), (2388 * 1.25 + 1024 * 0.15 + 287 * 4.25) / 1e6);
  // Unknown models are priced high so the budget never under-counts.
  assert.equal(findPrice('some-new-model').known, false);
  close(costUsd('some-new-model', 1_000_000, 0), 3);
  // Models without a cached rate charge cached tokens at the full input rate.
  close(costUsd('gemini-3.5-flash', 1_000_000, 0, 500_000), 1.5);
});

test('usage: reasoning inside completion (Meta/OpenAI) is not double-counted', () => {
  const u = readUsage({ prompt_tokens: 1000, completion_tokens: 600, total_tokens: 1600, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens_details: { reasoning_tokens: 450 } });
  assert.deepEqual(u, { promptTokens: 1000, cachedTokens: 400, completionTokens: 600, reasoningTokens: 450, reasoningSeparate: false });
});

test('usage: reasoning reported outside completion is added to billed output', () => {
  const u = readUsage({ prompt_tokens: 1000, completion_tokens: 150, total_tokens: 1600, reasoning_tokens: 450 });
  assert.equal(u.completionTokens, 600);
  assert.equal(u.reasoningSeparate, true);
});

test('usage: missing usage is null (never guessed)', () => {
  assert.equal(readUsage(null), null);
  assert.equal(readUsage({}), null);
  assert.equal(readUsage({ prompt_tokens: 0, completion_tokens: 0 }), null);
});

test('reasoning effort: only sent when set; fast model has its own knob', async () => {
  const { config } = await import('../src/config/env.js');
  Object.assign(config, { AI_MODEL: 'muse-spark-1.3', AI_FAST_MODEL: 'muse-spark-1.1', AI_REASONING_EFFORT: '', AI_FAST_REASONING_EFFORT: '' });
  assert.equal(reasoningEffortFor('muse-spark-1.3'), null);
  Object.assign(config, { AI_REASONING_EFFORT: 'low', AI_FAST_REASONING_EFFORT: 'minimal' });
  assert.equal(reasoningEffortFor('muse-spark-1.3'), 'low');
  assert.equal(reasoningEffortFor('muse-spark-1.1'), 'minimal');
});

test('recharge texts: every language has both variants, the brand intact, RTL marked', () => {
  const codes = Object.keys(RECHARGE_MESSAGES);
  assert.ok(codes.length >= 80, `only ${codes.length} languages`);
  const indian = ['as', 'bn', 'brx', 'doi', 'gu', 'hi', 'kn', 'ks', 'kok', 'mai', 'ml', 'mni', 'mr', 'ne', 'or', 'pa', 'sa', 'sat', 'sd', 'ta', 'te', 'ur'];
  for (const c of [...indian, 'en', 'hinglish']) assert.ok(RECHARGE_MESSAGES[c], `missing ${c}`);
  for (const [code, row] of Object.entries(RECHARGE_MESSAGES)) {
    for (const v of ['free', 'balance']) {
      assert.ok(typeof row[v] === 'string' && row[v].length > 20, `${code}.${v}`);
      assert.ok(row[v].includes('B0SS'), `${code}.${v} keeps B0SS`);
    }
    assert.notEqual(row.free, row.balance, `${code} variants differ`);
    assert.ok(['ltr', 'rtl'].includes(row.dir));
  }
  for (const c of ['ar', 'ur', 'he', 'fa']) assert.equal(RECHARGE_MESSAGES[c].dir, 'rtl');
  assert.deepEqual([...RTL_LANGUAGES].sort(), codes.filter((c) => RECHARGE_MESSAGES[c].dir === 'rtl').sort());
  assert.equal(rechargeMessage('xx-unknown', 'free').language, 'en');
  assert.equal(rechargeMessage('ur', 'balance').dir, 'rtl');
});

test('language detection: local, no AI', () => {
  const cases = {
    'Hola, necesito ayuda con mi cuenta por favor': 'es',
    'bhai ye site check karo na': 'hinglish',
    'नमस्ते मुझे मदद चाहिए': 'hi',
    'میں آپ سے بات کرنا چاہتا ہوں': 'ur',
    'مرحبا، أحتاج إلى مساعدة في حسابي': 'ar',
    'Привет, мне нужна помощь': 'ru',
    '我需要帮助': 'zh',
    'こんにちは、助けてください': 'ja',
    'please scan example.com for open redirects': 'en',
  };
  for (const [text, code] of Object.entries(cases)) assert.equal(detectUserLanguage(text), code, text);
  assert.equal(detectUserLanguage('ok'), null);
});

test('redaction: server secrets and key-shaped strings never pass', () => {
  const s = redactSecrets('key meta-test-key-0123456789abcdef, sk-proj-abcdefghijklmnopqrstuv, Authorization: Bearer abc.def.ghijklmnop');
  assert.ok(!s.includes('meta-test-key-0123456789abcdef'));
  assert.ok(!s.includes('sk-proj-abcdefghijklmnopqrstuv'));
  assert.ok(!s.includes('abc.def.ghijklmnop'));
  // Tool results: only the server's OWN secrets are masked (a key found on a target is a finding).
  const r = maskServerSecrets({ body: 'env: AI_API_KEY=meta-test-key-0123456789abcdef', found: 'sk-live-target0123456789abcdef' });
  assert.ok(!r.body.includes('meta-test-key'));
  assert.equal(r.found, 'sk-live-target0123456789abcdef');
});
