/*
  Arrow-key navigation for role="tablist" rows (Goals, Armory, Library,
  War Room, Settings help, admin). Tabs stay in the Tab order as before;
  Left/Right/Home/End additionally move focus and select, matching the
  native tab pattern people expect from Google/Microsoft products.
*/

/** Index the key should move to, or null when the key is not a tab key. */
export function tabKeyTarget(key, index, count) {
  if (!count || index < 0) return null;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/** onKeyDown handler for a tablist container: focus + select the target tab. */
export function handleTabListKeyDown(event) {
  const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]:not(:disabled)')];
  const index = tabs.indexOf(document.activeElement);
  const target = tabKeyTarget(event.key, index, tabs.length);
  if (target === null) return;
  event.preventDefault();
  tabs[target].focus({ preventScroll: true });
  // Keep the tab visible inside a scrolling rail (War Room on phones)
  tabs[target].scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  tabs[target].click();
}
