import assert from 'node:assert/strict';
import test from 'node:test';
import {
  drawerRevealFromPointer,
  edgeProgress,
  panelWidthFromPointer,
  rightPanelRevealFromPointer,
  snapOpen,
  snapOpenRight,
} from '../src/layouts/sidebarEdgeLogic.js';

test('edge line: desktop panel width follows pointer past the rail, clamped', () => {
  assert.equal(panelWidthFromPointer(80, 80, 280), 0);
  assert.equal(panelWidthFromPointer(220, 80, 280), 140);
  assert.equal(panelWidthFromPointer(999, 80, 280), 280);
  assert.equal(panelWidthFromPointer(0, 80, 280), 0);
});

test('edge line: mobile drawer reveal follows pointer, clamped', () => {
  assert.equal(drawerRevealFromPointer(0, 320), 0);
  assert.equal(drawerRevealFromPointer(160, 320), 160);
  assert.equal(drawerRevealFromPointer(500, 320), 320);
});

test('edge line: release snaps by position, flick wins', () => {
  assert.equal(snapOpen(200, 280), true);
  assert.equal(snapOpen(80, 280), false);
  assert.equal(snapOpen(40, 280, 0.8), true); // flick open from nearly shut
  assert.equal(snapOpen(260, 280, -0.8), false); // flick shut from nearly open
});

test('edge line: progress is 0..1', () => {
  assert.equal(edgeProgress(0, 280), 0);
  assert.equal(edgeProgress(140, 280), 0.5);
  assert.equal(edgeProgress(999, 280), 1);
  assert.equal(edgeProgress(10, 0), 0);
});

test('right edge line: panel reveal follows pointer from the right, clamped', () => {
  assert.equal(rightPanelRevealFromPointer(1440, 1440, 336), 0);
  assert.equal(rightPanelRevealFromPointer(1272, 1440, 336), 168);
  assert.equal(rightPanelRevealFromPointer(0, 1440, 336), 336);
  assert.equal(rightPanelRevealFromPointer(2000, 1440, 336), 0);
});

test('right edge line: release snaps by position, flick left opens / right shuts', () => {
  assert.equal(snapOpenRight(240, 336), true);
  assert.equal(snapOpenRight(100, 336), false);
  assert.equal(snapOpenRight(40, 336, -0.8), true); // flick left from nearly shut
  assert.equal(snapOpenRight(320, 336, 0.8), false); // flick right from nearly open
});
