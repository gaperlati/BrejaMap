/**
 * Tests for the atomic venue write helpers (no database): run with `npm run test:scripts`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { BeerPrice } from "@/types";
import {
  buildCreateVenueArgs,
  buildUpdateVenueArgs,
  flagVenueForReview,
  parseVenueRpcPayload,
  runVenueWrite,
  toRpcPrices,
  type RpcClient,
} from "./venue-writes";
import {
  confirmErrorMessage,
  isBackendNotConfigured,
  isServiceUnavailable,
  loadVenuesErrorMessage,
  reportErrorMessage,
  saveErrorMessage,
  type ApiError,
} from "./api";

const VENUE_ID = "11111111-2222-4333-8444-555555555555";

const PRICES: BeerPrice[] = [
  { type: "chope", label: "Brahma", priceBRL: 9.9, volumeMl: 300 },
  { type: "lata", label: "Skol", priceBRL: 6 },
];

const VENUE_ROW = {
  id: VENUE_ID,
  name: "Bar do Centro",
  address: "Rua Episcopal, 100",
  neighborhood: "Centro",
  city: "São Carlos",
  state: "SP",
  lat: -22.0175,
  lng: -47.8908,
  has_happy_hour: true,
  happy_hour_details: "17h–19h",
  photo_url: null,
  created_at: "2026-10-01T12:00:00Z",
  user_added: true,
  source: "user",
  external_id: null,
};

const PRICE_ROWS = [
  {
    id: "p1",
    venue_id: VENUE_ID,
    type: "chope",
    label: "Brahma",
    price_brl: 9.9,
    volume_ml: 300,
    created_at: "2026-10-01T12:00:00Z",
  },
  {
    id: "p2",
    venue_id: VENUE_ID,
    type: "lata",
    label: "Skol",
    price_brl: 6,
    volume_ml: null,
    created_at: "2026-10-01T12:00:00Z",
  },
];

function fakeClient(response: { data: unknown; error: unknown } | Error) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const client: RpcClient = {
    async rpc(fn, args) {
      calls.push({ fn, args });
      if (response instanceof Error) throw response;
      return response;
    },
  };
  return { client, calls };
}

function silenceConsoleError(t: { mock: { method: (obj: object, name: string, impl: () => void) => unknown } }) {
  t.mock.method(console, "error", () => {});
}

test("toRpcPrices maps camelCase prices to table columns", () => {
  assert.deepEqual(toRpcPrices(PRICES), [
    { type: "chope", label: "Brahma", price_brl: 9.9, volume_ml: 300 },
    { type: "lata", label: "Skol", price_brl: 6, volume_ml: null },
  ]);
});

test("buildUpdateVenueArgs: prices only leaves happy hour untouched", () => {
  const args = buildUpdateVenueArgs(VENUE_ID, { happyHourDetails: "", beerPrices: PRICES });
  assert.equal(args.p_venue_id, VENUE_ID);
  assert.equal(args.p_edited_by, null, "anonymous edits record no editor");
  assert.equal(args.p_update_happy_hour, false);
  assert.equal(args.p_replace_prices, true);
  assert.equal((args.p_prices as unknown[]).length, 2);
});

test("buildUpdateVenueArgs: happy hour only does not replace prices", () => {
  const args = buildUpdateVenueArgs(VENUE_ID, {
    hasHappyHour: true,
    happyHourDetails: "17h–19h",
    beerPrices: [],
  });
  assert.equal(args.p_update_happy_hour, true);
  assert.equal(args.p_has_happy_hour, true);
  assert.equal(args.p_happy_hour_details, "17h–19h");
  assert.equal(args.p_replace_prices, false);
  assert.deepEqual(args.p_prices, []);
});

test("buildUpdateVenueArgs records the signed-in editor", () => {
  const args = buildUpdateVenueArgs(
    VENUE_ID,
    { happyHourDetails: "", beerPrices: PRICES },
    "99999999-8888-4777-8666-555555555555"
  );
  assert.equal(args.p_edited_by, "99999999-8888-4777-8666-555555555555");
});

test("buildUpdateVenueArgs: turning happy hour off clears the details", () => {
  const args = buildUpdateVenueArgs(VENUE_ID, {
    hasHappyHour: false,
    happyHourDetails: "ignored",
    beerPrices: [],
  });
  assert.equal(args.p_update_happy_hour, true);
  assert.equal(args.p_has_happy_hour, false);
  assert.equal(args.p_happy_hour_details, null);
});

test("buildCreateVenueArgs passes every column and nulls empty happy hour details", () => {
  const args = buildCreateVenueArgs({
    name: "Bar Novo",
    address: "Endereço não informado",
    neighborhood: "",
    city: "São Carlos",
    state: "SP",
    lat: -22.01,
    lng: -47.89,
    hasHappyHour: true,
    happyHourDetails: "",
    beerPrices: PRICES,
    createdBy: "99999999-8888-4777-8666-555555555555",
  });
  assert.equal(args.p_name, "Bar Novo");
  assert.equal(args.p_created_by, "99999999-8888-4777-8666-555555555555");
  assert.equal(args.p_lat, -22.01);
  assert.equal(args.p_has_happy_hour, true);
  assert.equal(args.p_happy_hour_details, null);
  assert.equal((args.p_prices as unknown[]).length, 2);
});

test("parseVenueRpcPayload maps the venue and its prices", () => {
  const venue = parseVenueRpcPayload({ venue: VENUE_ROW, beer_prices: PRICE_ROWS });
  assert.ok(venue);
  assert.equal(venue.id, VENUE_ID);
  assert.equal(venue.hasHappyHour, true);
  assert.equal(venue.happyHourDetails, "17h–19h");
  assert.equal(venue.photoUrl, undefined);
  assert.deepEqual(venue.beerPrices, [
    { id: "p1", type: "chope", label: "Brahma", priceBRL: 9.9, volumeMl: 300 },
    { id: "p2", type: "lata", label: "Skol", priceBRL: 6, volumeMl: undefined },
  ]);
});

test("rowToVenue maps prices_unverified and never exposes author or moderation columns", () => {
  const venue = parseVenueRpcPayload({
    venue: {
      ...VENUE_ROW,
      user_added: false,
      source: "osm",
      prices_unverified: true,
      needs_review: true,
      created_by: "99999999-8888-4777-8666-555555555555",
      last_edited_by: "99999999-8888-4777-8666-555555555555",
      last_edited_at: "2026-10-02T12:00:00Z",
    },
    beer_prices: PRICE_ROWS,
  });
  assert.ok(venue);
  assert.equal(venue.pricesUnverified, true);
  assert.equal(venue.userAdded, false);
  assert.equal(venue.fromOsm, true);
  const serialized = JSON.stringify(venue);
  assert.ok(!serialized.includes("99999999-8888"));
  assert.ok(!("needsReview" in venue));
});

test("rowToVenue: rows from before migration 004 are not unverified", () => {
  const venue = parseVenueRpcPayload({ venue: { ...VENUE_ROW, user_added: false }, beer_prices: [] });
  assert.ok(venue);
  assert.equal(venue.pricesUnverified, false);
});

test("parseVenueRpcPayload rejects malformed payloads", () => {
  assert.equal(parseVenueRpcPayload("oops"), null);
  assert.equal(parseVenueRpcPayload({ venue: null, beer_prices: [] }), null);
  assert.equal(parseVenueRpcPayload({ venue: VENUE_ROW }), null);
});

test("runVenueWrite: success makes exactly one rpc call", async () => {
  const { client, calls } = fakeClient({ data: { venue: VENUE_ROW, beer_prices: PRICE_ROWS }, error: null });
  const args = buildUpdateVenueArgs(VENUE_ID, { happyHourDetails: "", beerPrices: PRICES });
  const result = await runVenueWrite(client, "update_venue_and_prices", args);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fn, "update_venue_and_prices");
  assert.deepEqual(calls[0].args, args);
  assert.ok(result.ok);
  assert.equal(result.venue.beerPrices.length, 2);
});

test("runVenueWrite: null payload means the venue does not exist", async () => {
  const { client } = fakeClient({ data: null, error: null });
  const result = await runVenueWrite(client, "update_venue_and_prices", {});
  assert.deepEqual(result, { ok: false, reason: "not_found" });
});

test("runVenueWrite: database errors are reported without the raw message", async (t) => {
  silenceConsoleError(t);
  const { client } = fakeClient({
    data: null,
    error: { code: "23514", message: 'new row violates check constraint "beer_prices_price_brl_check"' },
  });
  const result = await runVenueWrite(client, "update_venue_and_prices", {});
  assert.deepEqual(result, { ok: false, reason: "db_error" });
});

test("runVenueWrite: missing migration is a db_error", async (t) => {
  silenceConsoleError(t);
  const { client } = fakeClient({ data: null, error: { code: "PGRST202", message: "not found" } });
  const result = await runVenueWrite(client, "create_venue_with_prices", {});
  assert.deepEqual(result, { ok: false, reason: "db_error" });
});

test("runVenueWrite: a thrown network error is a db_error", async (t) => {
  silenceConsoleError(t);
  const { client } = fakeClient(new TypeError("fetch failed"));
  const result = await runVenueWrite(client, "create_venue_with_prices", {});
  assert.deepEqual(result, { ok: false, reason: "db_error" });
});

test("runVenueWrite: unexpected payload is a db_error", async (t) => {
  silenceConsoleError(t);
  const { client } = fakeClient({ data: { something: "else" }, error: null });
  const result = await runVenueWrite(client, "create_venue_with_prices", {});
  assert.deepEqual(result, { ok: false, reason: "db_error" });
});

function apiError(status: number | undefined, message: string): ApiError {
  const err = new Error(message) as ApiError;
  err.status = status;
  return err;
}

test("loadVenuesErrorMessage never shows raw server text", () => {
  assert.match(loadVenuesErrorMessage(apiError(503, "Database not configured")), /Backend não configurado/);
  assert.match(loadVenuesErrorMessage(apiError(400, "Bounds too large; zoom in")), /aproxime o mapa/);
  const generic = "Não foi possível carregar os bares. Verifique sua conexão e tente novamente.";
  assert.equal(loadVenuesErrorMessage(new TypeError("Failed to fetch")), generic);
  const ours = "Não foi possível carregar os bares agora. Tente de novo mais tarde.";
  assert.equal(loadVenuesErrorMessage(apiError(500, "Failed to load venues")), ours);
  assert.equal(loadVenuesErrorMessage(apiError(500, "<html>Cloudflare</html>")), ours);
  assert.match(loadVenuesErrorMessage(apiError(429, "API error: 429")), /Aguarde um minuto/);
});

test("flagVenueForReview: true is ok, false is not_found", async () => {
  const ok = fakeClient({ data: true, error: null });
  assert.deepEqual(await flagVenueForReview(ok.client, VENUE_ID), { ok: true });
  assert.deepEqual(ok.calls, [{ fn: "flag_venue_for_review", args: { p_venue_id: VENUE_ID } }]);

  const missing = fakeClient({ data: false, error: null });
  assert.deepEqual(await flagVenueForReview(missing.client, VENUE_ID), { ok: false, reason: "not_found" });
});

test("flagVenueForReview: errors and odd payloads are db_error", async (t) => {
  silenceConsoleError(t);
  for (const response of [
    { data: null, error: { code: "PGRST202", message: "not found" } },
    { data: null, error: null },
    new TypeError("fetch failed"),
  ]) {
    const { client } = fakeClient(response);
    assert.deepEqual(await flagVenueForReview(client, VENUE_ID), { ok: false, reason: "db_error" });
  }
});

test("saveErrorMessage maps 401 and 429 to friendly pt-BR messages", () => {
  assert.equal(
    saveErrorMessage(apiError(401, "Authentication required")),
    "Faça login para adicionar um novo bar."
  );
  assert.equal(
    saveErrorMessage(apiError(429, "Too many requests")),
    "Muitas alterações em pouco tempo. Aguarde alguns minutos e tente novamente."
  );
  assert.match(saveErrorMessage(apiError(403, "User edits are disabled in production")), /temporariamente desativado/);
  assert.equal(saveErrorMessage(apiError(404, "Venue not found")), "Este bar não existe mais.");
  assert.match(saveErrorMessage(apiError(400, "Invalid beer prices")), /R\$ 1 e R\$ 500.*5000 ml/);
  assert.equal(
    saveErrorMessage(new TypeError("Failed to fetch")),
    "Erro ao salvar. Verifique sua conexão e tente novamente."
  );
});

test("errors on our side are not blamed on the visitor's connection", () => {
  for (const status of [500, 503, 504, 540]) {
    const e = apiError(status, "Failed to load venues");
    assert.equal(isServiceUnavailable(e), true);
    for (const message of [saveErrorMessage, reportErrorMessage, confirmErrorMessage, loadVenuesErrorMessage]) {
      assert.match(message(e), /Tente de novo mais tarde\.$/);
      assert.doesNotMatch(message(e), /conexão/);
    }
  }
  assert.match(saveErrorMessage(apiError(500, "")), /temporariamente indisponível/);
  for (const e of [new TypeError("Failed to fetch"), apiError(400, "Invalid bounds"), apiError(429, "")]) {
    assert.equal(isServiceUnavailable(e), false);
  }
});

test("only a missing database counts as the local demo, and only outside production", (t) => {
  const missing = apiError(503, "Database not configured");
  assert.equal(isBackendNotConfigured(missing), true);
  assert.equal(isBackendNotConfigured(apiError(503, "API error: 503")), false, "e.g. a paused deployment");
  assert.equal(isServiceUnavailable(missing), false);
  assert.match(loadVenuesErrorMessage(missing), /Backend não configurado/);

  const env = process.env as Record<string, string | undefined>;
  const before = env.NODE_ENV;
  t.after(() => {
    if (before === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = before;
  });
  env.NODE_ENV = "production";
  assert.equal(isServiceUnavailable(missing), true);
});

test("reportErrorMessage reuses the save messages for 403/404/429 only", () => {
  assert.match(reportErrorMessage(apiError(429, "Too many requests")), /Muitas alterações/);
  assert.match(reportErrorMessage(apiError(403, "disabled")), /temporariamente desativado/);
  assert.equal(reportErrorMessage(apiError(404, "Venue not found")), "Este bar não existe mais.");
  const generic = "Não foi possível enviar. Verifique sua conexão e tente novamente.";
  assert.equal(reportErrorMessage(apiError(400, "Invalid venue id")), generic);
  assert.equal(reportErrorMessage(new TypeError("Failed to fetch")), generic);
});
