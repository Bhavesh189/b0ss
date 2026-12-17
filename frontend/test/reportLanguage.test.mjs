// Cycle 21 report language (frontend): Bhavesh's draft flow + RTL helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHANGE_LANGUAGE_DRAFT, changeLanguageDraftFor, isReportFile, reportFileLanguage,
} from '../src/features/fileViewer/reportLanguage.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('draft: clicking drops exactly "Change the language into "', () => {
  assert.equal(CHANGE_LANGUAGE_DRAFT, 'Change the language into ');
  assert.equal(changeLanguageDraftFor('Hindi'), 'Change the language into Hindi');
  assert.equal(changeLanguageDraftFor(null), 'Change the language into ');
});

test('isReportFile: only reports/*.md', () => {
  assert.equal(isReportFile('reports/hunt-example.md'), true);
  assert.equal(isReportFile('reports/hunt-example.ur.md'), true);
  assert.equal(isReportFile('reports/hunt-example.pdf'), false);
  assert.equal(isReportFile('notes/x.md'), false);
  assert.equal(isReportFile('reports/../secret.md'), false);
});

test('reportFileLanguage: suffix decides code + RTL dir, canonical is English', () => {
  assert.deepEqual(reportFileLanguage('reports/x.md'), { code: 'en', dir: 'ltr' });
  assert.deepEqual(reportFileLanguage('reports/x.ur.md'), { code: 'ur', dir: 'rtl' });
  assert.deepEqual(reportFileLanguage('reports/x.ar.md'), { code: 'ar', dir: 'rtl' });
  assert.deepEqual(reportFileLanguage('reports/x.hi.md'), { code: 'hi', dir: 'ltr' });
  assert.deepEqual(reportFileLanguage('reports/x.hinglish.md'), { code: 'hinglish', dir: 'ltr' });
});

test('viewer wiring: top option drops draft, picker only completes it, RTL body', () => {
  const viewer = read('src/features/fileViewer/FileViewer.jsx');
  assert.match(viewer, /dropComposerDraft\(draftText\)/);
  assert.match(viewer, /CHANGE_LANGUAGE_DRAFT/);
  assert.match(viewer, /changeLanguageDraftFor\(picked\.name\)/);
  assert.match(viewer, /dir=\{lang\?\.dir\}/);
  assert.match(viewer, /api\.library\.reportLanguage\(file\.path\)/);
  const existing = read('src/features/chat/ExistingChat.jsx');
  assert.match(existing, /draft=\{composerDraft\}/);
  assert.match(existing, /onDraftApplied=\{consumeComposerDraft\}/);
  const composer = read('src/features/chat/Composer.jsx');
  // Focus + caret at end so the user finishes the sentence.
  assert.match(composer, /setSelectionRange\(draft\.text\.length, draft\.text\.length\)/);
  assert.match(composer, /onDraftApplied\?\.\(draft\.seq\)/);
});
