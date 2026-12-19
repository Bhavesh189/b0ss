// Match common words for a topic. Never send searches or form drafts to a server.
const aliases = {
  picture: 'avatar profile image picture upload photo photos size',
  payment: 'upi transaction billing token tokens receipt refund recharge charged pay paid',
  email: 'email address google account password login sign in',
  report: 'issue error bug diagnostics support contact feedback',
  privacy: 'privacy delete data grievance complaint contact support',
};
const fillers = new Set('a an and are can do does for how i in is it me my of on the to what where why'.split(' '));

function words(text) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function filterArticles(articles, query) {
  if (!query.trim()) return articles;
  const all = words(query);
  if (!all.length) return [];
  const terms = all.filter((word) => !fillers.has(word));
  const keys = terms.length ? terms : all;
  return articles.filter(({ question, answer, topic }) => {
    const text = [question, answer, aliases[topic]].join(' ').toLowerCase();
    return keys.every((term) => text.includes(term));
  });
}
