/**
 * Imperative access to the live Google Map, handed to the page through the
 * `onReady` callback of `Map` (a `ref` on the `next/dynamic` wrapper is not
 * forwarded reliably, which left "Buscar bares" using stale state bounds).
 *
 * Kept free of React/Google imports so it can be tested with `node --test`.
 */

export interface MapBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface MapViewport {
  bounds: MapBounds;
  /** The map's own centre. The middle of the latitudes is not it: the projection stretches them. */
  center: { lat: number; lng: number };
  zoom: number;
}

export interface MapHandle {
  /** Reads bounds/zoom from the map instance at call time (never cached). */
  getCurrentBounds(): MapViewport | null;
}

interface LatLngLike {
  lat(): number;
  lng(): number;
}

/** Minimal subset of `google.maps.Map` used here. */
export interface MapLike {
  getBounds(): { getNorthEast(): LatLngLike; getSouthWest(): LatLngLike } | null | undefined;
  getCenter(): LatLngLike | null | undefined;
  getZoom(): number | null | undefined;
}

export function readMapViewport(map: MapLike): MapViewport | null {
  const bounds = map.getBounds();
  const center = map.getCenter();
  const zoom = map.getZoom();
  if (!bounds || !center || zoom == null) return null;
  const ne = bounds.getNorthEast();
  const sw = bounds.getSouthWest();
  return {
    bounds: { south: sw.lat(), west: sw.lng(), north: ne.lat(), east: ne.lng() },
    center: { lat: center.lat(), lng: center.lng() },
    zoom,
  };
}

export function createMapHandle(map: MapLike): MapHandle {
  return { getCurrentBounds: () => readMapViewport(map) };
}

/** `idle`: the map stopped. `changing`: it may still be moving. */
export type ViewportReportReason = "idle" | "changing";

/**
 * Reports the live viewport of `map`, skipping positions already reported. The final `idle` report
 * is never skipped because a `changing` one had the same position: a move made in one step, such as
 * one click on the zoom buttons, reaches its final position before it is idle.
 */
export function createViewportReporter(
  map: MapLike,
  onReport: (viewport: MapViewport, reason: ViewportReportReason) => void
): (reason: ViewportReportReason) => void {
  let lastKey = "";
  let settled = false;
  return (reason) => {
    const viewport = readMapViewport(map);
    if (!viewport) return;
    const { bounds, zoom } = viewport;
    const key = `${zoom}|${bounds.south.toFixed(4)}|${bounds.west.toFixed(4)}`;
    if (key === lastKey && (settled || reason === "changing")) return;
    lastKey = key;
    settled = reason === "idle";
    onReport(viewport, reason);
  };
}

/**
 * Stores `handle` in `slot` and returns a release function that clears it only
 * if it still holds this same handle, so a late cleanup from an old map
 * (remount, StrictMode double effects) never wipes the handle of a newer one.
 */
export function attachMapHandle(
  slot: { current: MapHandle | null },
  handle: MapHandle
): () => void {
  slot.current = handle;
  return () => {
    if (slot.current === handle) slot.current = null;
  };
}
