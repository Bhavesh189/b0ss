export const policyAnchor = (heading) =>
  heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');

function excerpt(text, position) {
  if (position < 0) return '';
  const start = Math.max(0, position - 55);
  const end = start + 180;
  return (start ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
}

export function policyResults(pages, query) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const results = [];
  for (const { page, title, sections } of pages) {
    for (const { heading, body, list } of sections) {
      const label = (title + ' ' + heading).toLowerCase();
      const text = [body, ...(list ?? [])].filter(Boolean).join(' ');
      const content = text.toLowerCase();
      const remaining = terms.filter((term) => !label.includes(term));
      if (!remaining.every((term) => content.includes(term))) continue;
      // Show where a match came from when it isn't apparent in the heading.
      const context = remaining.length ? excerpt(text, content.indexOf(remaining[0])) : '';
      results.push({ page, title, heading, context });
    }
  }
  return results;
}
