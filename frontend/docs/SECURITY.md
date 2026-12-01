# Frontend security notes

How this app handles untrusted content, credentials and links. Backend rules are in
[`API_CONTRACT.md`](API_CONTRACT.md) (see "Security requirements" under Armory).

## Rendering untrusted text

- Nothing is rendered with `innerHTML` or `dangerouslySetInnerHTML`. Chat markdown
  (`src/components/markdown/Markdown.jsx`) is parsed into React elements, so
  message text, file names and API strings are always escaped by React. No HTML
  sanitiser is needed for that reason; if raw HTML rendering is ever added, it must
  go through DOMPurify first.
- Markdown links are only rendered for `https:`, `http:` and `mailto:` URLs; any
  other scheme (e.g. `javascript:`) renders as plain text.

## Links and redirects from the API

- `src/utils/url.js` (`safeUrl`, `goToSafeUrl`) guards every URL the API hands us
  (OAuth `authUrl`, wallet `checkoutUrl`, signed download URLs, space and program
  links): only `https:` or same-origin URLs are followed.
- External links open with `target="_blank" rel="noopener noreferrer"`.
- Library downloads use a short-lived signed URL fetched per click
  (`GET /files/:id/download`); download links are never stored.

## Credentials and tokens

- The session token is kept in `localStorage` (`src/services/http/tokenStore.js`)
  and sent only as an `Authorization: Bearer` header to `VITE_API_BASE_URL`.
- Tokens never go into URLs. The voice WebSocket authenticates with a first
  `{"type":"auth"}` frame instead of a query parameter.
- Bug bounty API tokens (Armory) are typed into a password field with password
  managers' autofill disabled, sent once to `POST /armory/platforms/:id/connect`,
  and dropped from memory when the dialog closes. The UI never receives them back.
  Platform passwords are never asked for.
- No secrets are bundled: the only build-time values are the public `VITE_*`
  variables listed in the README. A 401 clears the token and returns to sign-in.
- No tokens, credentials or message content are written to the console.

## Content-Security-Policy

The app needs no inline scripts or `eval`: the pre-paint theme script is the
external file `public/theme-init.js`. A suitable policy for the host (GitHub Pages
can't set headers; use a proxy/CDN such as Cloudflare, or a host with header
support):

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: https:;
font-src 'self';
connect-src 'self' https://api.hackwithai.xyz wss://api.hackwithai.xyz;
media-src 'self' blob: https:;
frame-ancestors 'none';
base-uri 'self';
form-action 'self';
```

`style-src 'unsafe-inline'` is needed for React `style` props (CSS variables such as
progress widths and sidebar width). Replace the API host with the real one.

## Dependencies

- Run `npm audit --omit=dev` before each release. (It could not be run in the build
  sandbox used for this release because the registry audit endpoint was blocked; run
  it locally or in CI.)
- The dev-only mock API (`src/services/mock/`) sits behind `import.meta.env.DEV` and
  is removed from production bundles.

## Reporting

Report security issues privately to the maintainer rather than in a public issue.
