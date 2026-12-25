/**
 * Tests for the bounds sent to the server: run with `npm run test:scripts`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchVenuesInBounds } from "./api";
import { distanceKm, expandBounds, snapBoundsToGrid } from "./geo";

test("snapBoundsToGrid grows outward to 0.01 degree edges and keeps edges already on the grid", () => {
  assert.deepEqual(snapBoundsToGrid({ south: -22.0312, west: -47.9101, north: -21.9899, east: -47.8701 }), {
    south: -22.04,
    west: -47.92,
    north: -21.98,
    east: -47.87,
  });
  const onGrid = { south: -22.04, west: -47.92, north: -21.98, east: -47.87 };
  assert.deepEqual(snapBoundsToGrid(onGrid), onGrid);
});

test("snapBoundsToGrid always contains the original area and adds at most one cell per side", () => {
  for (let i = 0; i < 5000; i++) {
    const south = -25 + ((i * 0.6180339) % 5);
    const west = -53 + ((i * 0.7548776) % 9);
    const b = { south, west, north: south + 0.0123 + (i % 50) / 100, east: west + 0.0171 + (i % 70) / 100 };
    const g = snapBoundsToGrid(b);
    for (const growth of [b.south - g.south, b.west - g.west, g.north - b.north, g.east - b.east]) {
      assert.ok(growth >= -1e-9 && growth <= 0.01 + 1e-9, `${JSON.stringify(b)} -> ${JSON.stringify(g)}`);
    }
  }
});

test("GET /api/venues never receives the user's position as the centre of the area", async (t) => {
  let url = "";
  t.mock.method(globalThis, "fetch", async (input: string) => {
    url = input;
    return Response.json({ venues: [], truncated: false });
  });
  const requested = new Set<string>();
  // Users up to ~300 m apart, each with the map centred on them (phone at zoom 14).
  for (let i = 0; i < 10; i++) {
    const user = { lat: -22.0087341 + i * 0.0003, lng: -47.8909172 };
    const view = { south: user.lat - 0.021, north: user.lat + 0.021, west: user.lng - 0.0168, east: user.lng + 0.0168 };
    await fetchVenuesInBounds(expandBounds(view));
    const bounds = new URL(url, "http://localhost").searchParams.get("bounds")!;
    assert.match(bounds, /^-?\d+(\.\d{1,2})?(,-?\d+(\.\d{1,2})?){3}$/);
    requested.add(bounds);
    const [south, west, north, east] = bounds.split(",").map(Number);
    assert.ok(distanceKm(user, { lat: (south + north) / 2, lng: (west + east) / 2 }) > 0.02);
  }
  assert.ok(requested.size <= 2, "neighbours send the same area");
});
