export const policyAnchor = (heading) =>
  heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');

export function policyResults(pages, query) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return pages.flatMap(({ page, title, sections }) =>
    sections.filter(({ heading, body, list }) => {
      const text = [title, heading, body, ...(list ?? [])].join(' ').toLowerCase();
      return terms.every((term) => text.includes(term));
    }).map(({ heading }) => ({ page, title, heading })));
}
