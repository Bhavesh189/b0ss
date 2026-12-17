/*
  Pure geometry for the sidebar edge line (Muse-style): the line sits on
  the sidebar's edge, a click toggles it, and holding + dragging it pulls
  the sidebar open or pushes it shut. Kept free of React/DOM so the snap
  behaviour is unit-testable.
*/

export const EDGE_DRAG_START_PX = 6;
export const EDGE_HOLD_MS = 320;

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Dragged panel width (desktop hunts panel) from the pointer's x. */
export function panelWidthFromPointer(pointerX, railWidth, maxWidth) {
  return clamp(pointerX - railWidth, 0, maxWidth);
}

/** Drawer reveal (mobile) from the pointer's x: 0 shut, drawerWidth open. */
export function drawerRevealFromPointer(pointerX, drawerWidth) {
  return clamp(pointerX, 0, drawerWidth);
}

/**
 * Where a released drag lands. Past ~40% of the travel it stays open,
 * under it it closes; a fast flick in either direction wins over position.
 */
export function snapOpen(reveal, fullWidth, velocityX = 0) {
  if (velocityX > 0.45) return true;
  if (velocityX < -0.45) return false;
  return reveal > fullWidth * 0.4;
}

/** Right panel reveal from the pointer's x: 0 shut, maxWidth open. */
export function rightPanelRevealFromPointer(pointerX, viewportWidth, maxWidth) {
  return clamp(viewportWidth - pointerX, 0, maxWidth);
}

/**
 * Snap for a right-edge panel: same 40% / flick rule, but a flick LEFT
 * (negative velocity) opens it and a flick right shuts it.
 */
export function snapOpenRight(reveal, fullWidth, velocityX = 0) {
  return snapOpen(reveal, fullWidth, -velocityX);
}

/** 0..1 openness, for fading panel content / backdrop while dragging. */
export function edgeProgress(reveal, fullWidth) {
  if (!fullWidth) return 0;
  return clamp(reveal / fullWidth, 0, 1);
}
