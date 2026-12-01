const DAY_MS = 24 * 60 * 60 * 1000;

// "Today", "Yesterday", or a short date like "Nov 28"
export function formatRelativeDate(isoString, now = new Date()) {
  const date = new Date(isoString);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = startOfToday - new Date(date.getFullYear(), date.getMonth(), date.getDate());

  if (diff <= 0) return 'Today';
  if (diff <= DAY_MS) return 'Yesterday';
  return date.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });
}

export function formatTime(isoString) {
  return new Date(isoString).toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function getGreeting(date = new Date()) {
  const hour = date.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}
