// Regression tests for the "Buscar bares" map handle.
// Run with `npm run test:scripts`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { attachMapHandle, createMapHandle, createViewportReporter, readMapViewport } from "./mapHandle.ts";

/** Fake `google.maps.Map` whose viewport can be moved like a user pan/zoom. */
function fakeMap(view) {
  const latLng = (lat, lng) => ({ lat: () => lat, lng: () => lng });
  return {
    view,
    getBounds() {
      if (!this.view) return undefined;
      const { south, west, north, east } = this.view.bounds;
      return { getNorthEast: () => latLng(north, east), getSouthWest: () => latLng(south, west) };
    },
    getCenter() {
      return this.view && latLng(this.view.center.lat, this.view.center.lng);
    },
    getZoom() {
      return this.view?.zoom;
    },
  };
}

const SAO_CARLOS = { bounds: { south: -22.03, west: -47.91, north: -21.99, east: -47.86 }, center: { lat: -22.01, lng: -47.885 }, zoom: 14 };
const SAO_PAULO = { bounds: { south: -23.58, west: -46.67, north: -23.53, east: -46.6 }, center: { lat: -23.555, lng: -46.635 }, zoom: 15 };

test("readMapViewport returns null before the map has bounds", () => {
  assert.equal(readMapViewport(fakeMap(null)), null);
});

test("handle reads live bounds/zoom at call time, not a snapshot", () => {
  const map = fakeMap(SAO_CARLOS);
  const handle = createMapHandle(map);
  assert.deepEqual(handle.getCurrentBounds(), SAO_CARLOS);
  map.view = SAO_PAULO; // user pans/zooms without any React state update
  assert.deepEqual(handle.getCurrentBounds(), SAO_PAULO);
});

test("release clears the slot so an unmounted map is never used", () => {
  const slot = { current: null };
  const release = attachMapHandle(slot, createMapHandle(fakeMap(SAO_CARLOS)));
  assert.ok(slot.current);
  release();
  assert.equal(slot.current, null);
});

test("late release of an old map does not clear a newer handle (remount/StrictMode)", () => {
  const slot = { current: null };
  const releaseOld = attachMapHandle(slot, createMapHandle(fakeMap(SAO_CARLOS)));
  const newer = createMapHandle(fakeMap(SAO_PAULO));
  const releaseNew = attachMapHandle(slot, newer);
  releaseOld();
  assert.equal(slot.current, newer);
  assert.deepEqual(slot.current.getCurrentBounds(), SAO_PAULO);
  releaseNew();
  assert.equal(slot.current, null);
});

test("StrictMode attach -> release -> attach leaves the handle set", () => {
  const slot = { current: null };
  const map = fakeMap(SAO_CARLOS);
  attachMapHandle(slot, createMapHandle(map))();
  const handle = createMapHandle(map);
  attachMapHandle(slot, handle);
  assert.equal(slot.current, handle);
});

/** Reporter over a fake map, with the reports it made as "reason zoom". */
function reporter(view) {
  const map = fakeMap(view);
  const reports = [];
  const report = createViewportReporter(map, (viewport, reason) => reports.push(`${reason} ${viewport.zoom}`));
  return { map, report, reports };
}

test("a move that ends in one step still gets its final report", () => {
  // One click on "-": Google Maps fires bounds_changed at the final position, then idle.
  const { map, report, reports } = reporter(SAO_CARLOS);
  report("idle");
  map.view = { ...SAO_CARLOS, bounds: { south: -22.05, west: -47.93, north: -21.97, east: -47.84 }, zoom: 13 };
  report("changing");
  report("idle");
  assert.deepEqual(reports, ["idle 14", "changing 13", "idle 13"]);
});

test("a settled position is reported once", () => {
  const { report, reports } = reporter(SAO_CARLOS);
  report("changing");
  report("changing");
  report("idle");
  // The page moving the map to where it already is must not start a loop.
  report("changing");
  report("idle");
  assert.deepEqual(reports, ["changing 14", "idle 14"]);
});
