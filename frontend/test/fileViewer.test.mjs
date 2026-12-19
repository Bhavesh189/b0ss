// File chips + file viewer: kind detection, preview plan, copy-as-Markdown, Library link, highlighter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { viewerKind, languageOf, typeLabel, previewPlan, asMarkdown, libraryLink, isTextKind, TEXT_PREVIEW_BYTES, BINARY_PREVIEW_BYTES } from '../src/features/fileViewer/fileKinds.js';
import { highlight } from '../src/utils/highlight.js';

test('viewerKind: extension first, then MIME type', () => {
  assert.equal(viewerKind('report.md', 'text/markdown'), 'markdown');
  assert.equal(viewerKind('reports/xss.MD'), 'markdown');
  assert.equal(viewerKind('xss.pdf', 'application/octet-stream'), 'pdf');
  assert.equal(viewerKind('screenshots/home.png'), 'image');
  assert.equal(viewerKind('evidence/chat/media/med_x/recording.webm'), 'video');
  assert.equal(viewerKind('recording', 'video/mp4'), 'video');
  assert.equal(typeLabel('recording.webm', 'video/webm'), 'Video');
  assert.equal(viewerKind('shot', 'image/webp'), 'image');
  assert.equal(viewerKind('exploit.py', 'application/octet-stream'), 'code');
  assert.equal(viewerKind('recon.json', 'application/json'), 'code');
  assert.equal(viewerKind('page.html', 'text/plain'), 'code');
  assert.equal(viewerKind('logs/scan.log', 'text/plain'), 'text');
  assert.equal(viewerKind('notes.txt'), 'text');
  assert.equal(viewerKind('weird', 'text/x-anything'), 'text');
  assert.equal(viewerKind('dump.bin', 'application/octet-stream'), 'binary');
  assert.equal(viewerKind('archive.zip'), 'binary');
  assert.equal(viewerKind('.env'), 'binary'); // a dot file has no extension here
  assert.equal(viewerKind('image.svg'), 'code'); // SVG is shown as source, never rendered
});

test('viewerKind: MIME parameters and stray whitespace never lose the preview', () => {
  // Stored MIME types can carry Content-Type parameters (upload part header,
  // older records): "application/pdf; charset=binary" is still a PDF.
  assert.equal(viewerKind('notes', 'text/markdown; charset=utf-8'), 'markdown');
  assert.equal(viewerKind('report', 'application/pdf; charset=binary'), 'pdf');
  assert.equal(viewerKind('shot', 'image/png; charset=binary'), 'image');
  assert.equal(viewerKind('clip', 'video/mp4; codecs="avc1.42E01E"'), 'video');
  assert.equal(viewerKind('shot', ' Image/JPEG ; charset=binary'), 'image');
  assert.equal(typeLabel('report', 'application/pdf; charset=binary'), 'PDF');
  assert.deepEqual(previewPlan({ name: 'shot', mimeType: 'image/png; charset=binary', size: 100 }), { load: 'full' });
  // Parameters must not smuggle a different type past the allow-list.
  assert.equal(viewerKind('x', 'image/pngx; charset=binary'), 'binary');
  assert.equal(viewerKind('x', 'image/svg+xml; charset=utf-8'), 'binary'); // SVG source only via extension
  assert.equal(viewerKind('x', ';image/png'), 'binary');
  assert.equal(viewerKind('x', null), 'binary');
});

test('labels: language and short type', () => {
  assert.deepEqual(languageOf('a.ts'), { label: 'TypeScript', lang: 'js' });
  assert.equal(languageOf('a.txt'), null);
  assert.equal(typeLabel('a.md'), 'Markdown');
  assert.equal(typeLabel('a.pdf'), 'PDF');
  assert.equal(typeLabel('a.jpeg'), 'JPG');
  assert.equal(typeLabel('a.log'), 'Log');
  assert.equal(typeLabel('a.py'), 'Python');
  assert.equal(typeLabel('a.zip'), 'ZIP');
  assert.equal(typeLabel('README'), 'File');
  assert.ok(isTextKind('markdown') && isTextKind('code') && isTextKind('text'));
  assert.ok(!isTextKind('image') && !isTextKind('pdf') && !isTextKind('binary'));
});

test('previewPlan: text capped at 1 MB, big binaries and unknown types download only', () => {
  assert.deepEqual(previewPlan({ name: 'a.md', size: 2000 }), { load: 'full' });
  assert.deepEqual(previewPlan({ name: 'a.log', size: TEXT_PREVIEW_BYTES + 1 }), { load: 'head', limit: TEXT_PREVIEW_BYTES });
  assert.deepEqual(previewPlan({ name: 'a.png', size: 5_000_000 }), { load: 'full' });
  assert.deepEqual(previewPlan({ name: 'a.pdf', size: BINARY_PREVIEW_BYTES + 1 }), { load: 'none', reason: 'too_large' });
  assert.deepEqual(previewPlan({ name: 'a.zip', size: 10 }), { load: 'none', reason: 'unsupported' });
  assert.deepEqual(previewPlan({ name: 'a.txt' }), { load: 'full' }); // unknown size
});

test('asMarkdown: Markdown as written, everything else fenced (fence never breaks)', () => {
  assert.equal(asMarkdown('# Hi\n', 'a.md'), '# Hi\n');
  assert.equal(asMarkdown('print(1)\n', 'x.py'), '```py\nprint(1)\n```');
  assert.equal(asMarkdown('a ``` b', 'n.txt'), '````txt\na ``` b\n````');
  assert.equal(asMarkdown('plain', 'README'), '```\nplain\n```');
});

test('crafted file names cannot break the Markdown fence or blow up the type chip', () => {
  // Extension is agent/target-controlled: newline/backticks in it must not
  // inject Markdown outside the fence when the copy is pasted somewhere.
  assert.equal(asMarkdown('hello', 'x.py\n# INJECTED heading'), '```\nhello\n```');
  assert.equal(asMarkdown('hello', 'x.```js'), '```\nhello\n```');
  assert.equal(asMarkdown('hello', 'x.py\r\n```\n# INJECTED'), '```\nhello\n```');
  assert.equal(asMarkdown('hello', `x.${'a'.repeat(100)}`), '```\nhello\n```');
  // Real language tags still ride the fence; CRLF body ends clean.
  assert.equal(asMarkdown('print(1)\r\n', 'x.py'), '```py\nprint(1)\n```');
  assert.equal(asMarkdown('int main(){}', 'x.c++'), '```c++\nint main(){}\n```');
  // Image matched by MIME with a junk/huge extension: chip stays short.
  assert.equal(typeLabel(`a.${'x'.repeat(200)}`, 'image/png'), 'Image');
  assert.equal(typeLabel('a.png', 'image/png'), 'PNG');
  assert.equal(typeLabel('shot', 'image/jpeg'), 'Image');
  // Binary chip: alphanumeric tag only, never newlines/control/emoji halves.
  assert.equal(typeLabel('a.zip\nEVIL'), 'ZIPEVI'); // newline stripped, capped at 6
  assert.equal(typeLabel('a.😀😀😀'), 'File');
  assert.equal(typeLabel('a.tar.gz'), 'GZ');
});

test('libraryLink: Library -> All files at the folder, file picked out', () => {
  assert.equal(libraryLink('reports/xss.md'), '/library?view=all&path=reports&file=reports%2Fxss.md');
  assert.equal(libraryLink('top.md', '/library'), '/library?view=all&file=top.md');
  assert.equal(libraryLink('hunts/h1/logs/a b.log'), '/library?view=all&path=hunts%2Fh1%2Flogs&file=hunts%2Fh1%2Flogs%2Fa+b.log');
});

const join = (tokens) => tokens.map((tok) => tok.text).join('');
const typesOf = (tokens, type) => tokens.filter((tok) => tok.type === type).map((tok) => tok.text);

test('highlight: tokens round-trip and mark the obvious things', () => {
  const js = "// find xss\nconst url = 'https://x.test/?q=<b>';\nif (n > 10) return fetch(url);\n";
  const tokens = highlight(js, 'js');
  assert.equal(join(tokens), js);
  assert.deepEqual(typesOf(tokens, 'comment'), ['// find xss']);
  assert.deepEqual(typesOf(tokens, 'string'), ["'https://x.test/?q=<b>'"]);
  assert.deepEqual(typesOf(tokens, 'number'), ['10']);
  assert.ok(typesOf(tokens, 'keyword').includes('const') && typesOf(tokens, 'keyword').includes('return'));

  const py = 'def go():\n    # note\n    return "ok"\n';
  const pyTokens = highlight(py, 'py');
  assert.equal(join(pyTokens), py);
  assert.deepEqual(typesOf(pyTokens, 'comment'), ['# note']);

  const json = '{"host": "a.test", "open": true, "ports": [80, 443]}';
  const jsonTokens = highlight(json, 'json');
  assert.equal(join(jsonTokens), json);
  assert.ok(typesOf(jsonTokens, 'keyword').includes('"host"')); // keys
  assert.ok(typesOf(jsonTokens, 'string').includes('"a.test"'));

  const html = '<!-- c --><script src="x.js"></script>\n\n';
  assert.equal(join(highlight(html, 'markup')), html);
  assert.ok(typesOf(highlight(html, 'markup'), 'tag').includes('<script'));

  // Unknown language / empty input / blank lines are safe
  assert.deepEqual(highlight('a\n\nb', 'nope'), [{ type: 'plain', text: 'a\n\nb' }]);
  assert.deepEqual(highlight('', 'js'), []);
  assert.equal(join(highlight('\n\n\n', 'sql')), '\n\n\n');
  assert.equal(join(highlight('SELECT * FROM t -- x\n', 'sql')), 'SELECT * FROM t -- x\n');
});

test('prototype-named extensions are binary, never code with an undefined label', () => {
  for (const name of ['payload.constructor', 'dump.__proto__', 'evidence/x.CONSTRUCTOR']) {
    assert.equal(viewerKind(name, 'application/octet-stream'), 'binary', name);
    assert.equal(languageOf(name), null, name);
    assert.equal(typeof typeLabel(name), 'string', name);
    assert.ok(typeLabel(name).length > 0, name);
    assert.deepEqual(previewPlan({ name, size: 5_000_000 }), { load: 'none', reason: 'unsupported' }, name);
  }
  // A real text MIME still wins for such a name, and real code is untouched.
  assert.equal(viewerKind('notes.constructor', 'text/plain'), 'text');
  assert.equal(typeLabel('notes.constructor', 'text/plain'), 'Text');
  assert.equal(viewerKind('exploit.py'), 'code');
  assert.equal(typeLabel('scan.log'), 'Log');
});
