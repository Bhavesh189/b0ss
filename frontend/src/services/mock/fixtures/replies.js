// Replies for the dev mock API, picked by simple keyword rules. Never shipped to production.

const rules = [
  {
    match: /code|react|bug|function|payload|request/i,
    reply:
      'Here is a minimal request to reproduce it:\n\n```http\nGET /api/invoices/1042 HTTP/1.1\nHost: api.example.com\nAuthorization: Bearer <your-own-token>\n```\n\nIf this returns another account\'s invoice, the access check is missing. Want me to draft the report?',
  },
  {
    match: /plan|recon|scope/i,
    reply: 'Plan:\n\n1. **Scope** — confirm in-scope assets first\n2. **Recon** — passive enumeration, then live-host checks\n3. **Test** — prioritise auth, access control and business logic\n\nShall I start with step 1?',
  },
];

export function pickReply(text) {
  const rule = rules.find((item) => item.match.test(text));
  if (rule) return rule.reply;
  return 'Understood. Give me the target or the details and I will take it step by step.';
}
