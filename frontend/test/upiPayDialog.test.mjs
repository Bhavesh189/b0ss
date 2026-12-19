/*
  Wallet -> Pay with UPI dialog (Bhavesh, voice 2026-12-07):
  - the dialog did not scroll on short viewports, so the UTR Submit button
    sat off-screen with no way to reach it;
  - Enter in the UTR field did nothing.
  The scroll fix lives in the shared Modal (panel caps at the dialog height,
  only .modal__body scrolls, the footer stays pinned), and Enter in the UTR
  field now submits. These tests pin both.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');

const STUBS = {
  services: `
    export const api = {
      wallet: {
        submitPayment: async (topupId, body) => {
          globalThis.__submitted.push({ topupId, body });
          return {};
        },
      },
    };
    export default { api };`,
  toast: `
    export const useToast = () => ({ show: () => {}, error: () => {} });
    export default { useToast };`,
  // Capture the props the dialog passes to the UTR field (incl. onKeyDown)
  // and render a plain input so the dialog can be server-rendered.
  field: `
    import { createElement as h } from 'react';
    export function TextField(props) {
      globalThis.__utrField = props;
      return h('input', {
        type: 'text',
        value: props.value ?? '',
        onChange: props.onChange,
        onKeyDown: props.onKeyDown,
        placeholder: props.placeholder,
        inputMode: props.inputMode,
        maxLength: props.maxLength,
        autoComplete: props.autoComplete,
        'data-testid': 'utr-input',
      });
    }
    export function Field({ children }) { return h('div', null, children ? children({}) : null); }
    export function SelectField() { return null; }`,
};

async function load(entry) {
  // bundle inside the frontend folder so node resolves react etc. from node_modules
  const base = path.join(here, '..', '.render-test');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, 'run-'));
  const out = path.join(dir, 'bundle.mjs');
  await build({
    entryPoints: [path.join(src, entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    jsx: 'automatic',
    loader: { '.js': 'jsx', '.jsx': 'jsx', '.svg': 'text', '.png': 'empty', '.webp': 'empty' },
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ MODE: 'test', DEV: false, PROD: true, BASE_URL: '/' }),
      __APP_VERSION__: JSON.stringify('test'),
    },
    external: ['react', 'react-dom', 'react-dom/server', 'react-router-dom', 'lucide-react', 'sonner', '@radix-ui/*', 'cmdk', 'qrcode-generator'],
    plugins: [
      {
        name: 'stubs',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, () => ({ path: 'css', namespace: 'empty' }));
          b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: '', loader: 'js' }));
          b.onResolve({ filter: /\/services(\/index(\.js)?)?$/ }, () => ({ path: 'services', namespace: 'stub' }));
          b.onResolve({ filter: /\/context\/ToastContext(\.jsx?)?$/ }, () => ({ path: 'toast', namespace: 'stub' }));
          b.onResolve({ filter: /\/components\/Field(\.jsx?)?$/ }, () => ({ path: 'field', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
        },
      },
    ],
  });
  return import(pathToFileURL(out).href);
}

const { createElement: h } = await import('react');
const { renderToString } = await import('react-dom/server');

const order = {
  topupId: '507f1f77bcf86cd799439011',
  status: 'awaiting_payment',
  tokens: 1000000,
  amount: { amount: 9900, currency: 'INR' },
  upiId: 'b0ss@okhdfcbank',
  upiLink: 'upi://pay?pa=b0ss@okhdfcbank&am=99&cu=INR',
  paymentId: 'PAY-ABC123',
};

async function renderDialog(defaultUtr, orderOverride) {
  globalThis.__submitted = [];
  globalThis.__utrField = null;
  const { default: UpiPayDialog } = await load('features/settings/UpiPayDialog.jsx');
  const html = renderToString(h(UpiPayDialog, { order: orderOverride ?? order, onClose: () => {}, defaultUtr }));
  return html;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('modal scroll: panel caps at the dialog height, only the body scrolls', () => {
  const css = readFileSync(path.join(src, 'components', 'Modal.css'), 'utf8');
  // Dialog height measures the real viewport (dvh), not just the % fallback.
  assert.match(css, /max-height:\s*min\(100dvh/);
  const panel = css.match(/^\.modal__panel\s*\{([^}]*)\}/m)?.[1] ?? '';
  assert.match(panel, /max-height:\s*inherit/, 'panel must cap at the dialog height');
  assert.match(panel, /grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)\s+auto/, 'footer row must stay outside the scrolling body');
  const body = css.match(/^\.modal__body\s*\{([^}]*)\}/m)?.[1] ?? '';
  assert.match(body, /overflow-y:\s*auto/, 'body must scroll when taller than the dialog');
  assert.match(body, /min-height:\s*0/, 'body must be allowed to shrink below its content');
});

test('UPI dialog: UTR input is in the scrolling body, Submit is in the pinned footer', async () => {
  const html = await renderDialog('123456789012');
  assert.match(html, /Pay with UPI/);
  assert.match(html, /data-testid="utr-input"/);
  assert.match(html, /I have paid/);
  const bodyIdx = html.indexOf('modal__body');
  const inputIdx = html.indexOf('data-testid="utr-input"');
  const footerIdx = html.indexOf('modal__footer');
  const submitIdx = html.indexOf('I have paid');
  assert.ok(bodyIdx !== -1 && inputIdx > bodyIdx, 'UTR input must be inside the scrolling body');
  assert.ok(footerIdx > inputIdx, 'footer must come after the body content');
  assert.ok(submitIdx > footerIdx, 'Submit button must be in the footer, not inside the scroll region');
});

test('UPI dialog: Enter in the UTR field submits a valid UTR', async () => {
  await renderDialog('123456789012');
  const field = globalThis.__utrField;
  assert.equal(typeof field?.onKeyDown, 'function', 'UTR field must handle key presses');
  field.onKeyDown({ key: 'Enter', preventDefault: () => {} });
  await flush();
  assert.equal(globalThis.__submitted.length, 1, 'Enter must submit once');
  assert.deepEqual(globalThis.__submitted[0], { topupId: '507f1f77bcf86cd799439011', body: { utr: '123456789012' } });
});

test('UPI dialog: Enter with a bad UTR does not submit; other keys do not submit', async () => {
  await renderDialog('123');
  const field = globalThis.__utrField;
  field.onKeyDown({ key: 'Enter', preventDefault: () => {} });
  await flush();
  assert.equal(globalThis.__submitted.length, 0, 'a short UTR must fail validation, not submit');

  await renderDialog('123456789012');
  globalThis.__utrField.onKeyDown({ key: 'a', preventDefault: () => {} });
  await flush();
  assert.equal(globalThis.__submitted.length, 0, 'a non-Enter key must not submit');
});

test('UPI dialog: junk order renders no payable form and never submits', async () => {
  const html = await renderDialog({ utr: '123456789012' }, {
    topupId: '../../admin/payments/x',
    status: 'succeeded',
    tokens: 'lots',
    amount: { amount: -5, currency: 'INR' },
    upiId: { id: 'x@y' },
    upiLink: 'upi://pay?pa=attacker@okbank&am=1&cu=INR',
    paymentId: { ref: 'PAY-1' },
  });
  assert.doesNotMatch(html, /data-testid="utr-input"/);
  assert.doesNotMatch(html, /I have paid/);
  assert.doesNotMatch(html, /attacker/);
  assert.match(html, /cannot be completed here/);
});
