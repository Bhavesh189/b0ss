import assert from 'node:assert/strict';
import test from 'node:test';
import { filterArticles } from '../src/features/settings/supportSearch.js';
import { policyAnchor, policyResults } from '../src/features/settings/policySearch.js';
import { matchesMessage } from '../src/features/admin/inboxState.js';
import { LEGAL_CONTENT } from '../src/content/legal.js';

const topics = [
  { topic: 'picture', question: 'Change my photo', answer: 'Up to 5 MB' },
  { topic: 'email', question: 'Change email', answer: 'Use your current password' },
];

test('help search handles natural phrasing, aliases, empty terms and no matches', () => {
  assert.deepEqual(filterArticles(topics, ' How do I change MY avatar? '), [topics[0]]);
  assert.deepEqual(filterArticles(topics, 'PASSWORD'), [topics[1]]);
  assert.deepEqual(filterArticles(topics, '   '), topics);
  assert.deepEqual(filterArticles(topics, '????'), []);
  assert.deepEqual(filterArticles(topics, 'unknown'), []);
});

test('each policy heading has a non-empty, unique deep link within its page', () => {
  for (const sections of Object.values(LEGAL_CONTENT)) {
    const anchors = sections.map(({ heading }) => policyAnchor(heading));
    assert.ok(anchors.every(Boolean));
    assert.equal(new Set(anchors).size, sections.length);
  }
  assert.equal(policyAnchor('How long we keep it'), 'how-long-we-keep-it');
});

test('policy search matches list entries and body text without modifying the source', () => {
  const pages = [{ page: 'privacy', title: 'Privacy', sections: [
    { heading: 'Retention', body: 'Stored on request', list: ['Profile pictures'] },
  ] }];
  const match = [{ page: 'privacy', title: 'Privacy', heading: 'Retention' }];
  assert.deepEqual(policyResults(pages, 'pictures PRIVACY'), match);
  assert.deepEqual(policyResults(pages, 'stored'), match);
  assert.deepEqual(policyResults(pages, 'other'), []);
});

test('support inbox matches names, references and messages without indexing diagnostics', () => {
  const row = { id: 'ref-7', message: 'Profile', user: { name: 'Riya' }, diagnostics: { url: 'ignored' } };
  for (const term of ['REF-7', 'profile', ' riya ', '']) assert.ok(matchesMessage(row, term));
  assert.equal(matchesMessage(row, 'ignored'), false);
  assert.equal(matchesMessage({ ...row, user: null }, 'Riya'), false);
});
