// Applies every supabase/migrations/*.sql file, in order, to a disposable in-memory Postgres
// (PGlite, no server) with a minimal Supabase bootstrap (anon / authenticated / service_role
// roles, auth.users, auth.uid() and Supabase's default privileges), then checks the database
// invariants the API relies on: RLS and grants, RPC permissions, atomic writes and price
// freshness. It never connects to a real database.
//
//   npm run test:db

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SKIP_REASON as skip,
  USER_A,
  USER_B,
  asRole as asRoleIn,
  migrationFiles,
  openMigratedDb,
  readMigration,
} from "./pglite-db.mjs";

// Functions the browser (anon/authenticated) may call directly through PostgREST. Everything
// else in public must be service_role only.
const CLIENT_CALLABLE_FUNCTIONS = new Set([]);

// Every SQL function that the API calls must exist with service_role EXECUTE.
const REQUIRED_RPCS = ["create_venue_with_prices", "update_venue_and_prices", "confirm_beer_price", "venue_rating_summaries"];

// Reserved for the SQL Editor (the owner): no API role, not even service_role, may use them.
const OWNER_ONLY_TABLES = new Set(["venue_history"]);
const OWNER_ONLY_FUNCTIONS = new Set(["log_price_history", "log_venue_details_history", "restore_venue"]);

const OLD_TS = "2020-01-01T00:00:00+00:00";

let db;

async function rows(sql, params) {
  return (await db.query(sql, params)).rows;
}

const asRole = (role, sub, fn) => asRoleIn(db, role, sub, fn);

async function createVenue(prices, extra = {}) {
  const result = await asRole("service_role", null, () =>
    rows(
      `select public.create_venue_with_prices(
         p_name => 'Bar Teste', p_address => 'Rua A, 1', p_neighborhood => 'Centro',
         p_city => 'São Carlos', p_state => 'SP', p_lat => -22.0, p_lng => -47.9,
         p_prices => $1::jsonb, p_created_by => $2::uuid ${extra.sql ?? ""}) as r`,
      [JSON.stringify(prices), USER_A]
    )
  );
  return result[0].r;
}

async function updateVenue(venueId, args) {
  const names = Object.keys(args);
  const sql = `select public.update_venue_and_prices(p_venue_id => $1::uuid${names
    .map((n, i) => `, ${n} => $${i + 2}`)
    .join("")}) as r`;
  const values = names.map((n) => (n === "p_prices" ? JSON.stringify(args[n]) : args[n]));
  return (await asRole("service_role", null, () => rows(sql, [venueId, ...values])))[0].r;
}

async function confirmPrice(venueId, priceId) {
  return (
    await asRole("service_role", null, () =>
      rows("select public.confirm_beer_price($1::uuid, $2::uuid) as r", [venueId, priceId])
    )
  )[0].r;
}

async function pricesOf(venueId) {
  return rows(
    "select id, type, label, price_brl::text as price, volume_ml, updated_at from public.beer_prices where venue_id = $1 order by label",
    [venueId]
  );
}

const CHOPE = { type: "chope", label: "Chope Pilsen", price_brl: 12.5, volume_ml: 300 };
const LATA = { type: "lata", label: "Lata Original", price_brl: 8, volume_ml: 350 };

before(async () => {
  if (skip) return;
  db = await openMigratedDb();
});

test("latest migration can be re-applied", { skip }, async () => {
  const latest = migrationFiles.at(-1);
  await db.exec(readMigration(latest));
});

/** Every privilege a browser role could use on a table. */
const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"];

async function publicTables(database) {
  return (
    await database.query(
      `select c.relname, c.relrowsecurity,
         exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as has_policy
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p') order by c.relname`
    )
  ).rows;
}

async function hasPrivilege(database, role, table, privilege) {
  return (await database.query("select has_table_privilege($1, $2, $3) as ok", [role, `public.${table}`, privilege]))
    .rows[0].ok;
}

// Tables without policies must be closed to the browser whichever defaults they were created
// under: with "legacy" the migrations have to revoke, with "current" they must not grant.
for (const defaults of ["current", "legacy"]) {
  test(`tables: RLS on, closed to browser roles, open to service_role (${defaults} default privileges)`, { skip }, async () => {
    const database = defaults === "current" ? db : await openMigratedDb(undefined, defaults);
    try {
      const tables = await publicTables(database);
      assert.ok(tables.length > 0);
      for (const { relname, relrowsecurity, has_policy } of tables) {
        assert.equal(relrowsecurity, true, `RLS disabled on public.${relname}`);
        for (const role of ["anon", "authenticated"]) {
          for (const privilege of has_policy ? ["TRUNCATE"] : TABLE_PRIVILEGES) {
            assert.equal(
              await hasPrivilege(database, role, relname, privilege),
              false,
              `${role} has ${privilege} on public.${relname}`
            );
          }
          if (has_policy) continue;
          await asRoleIn(database, role, role === "authenticated" ? USER_A : null, () =>
            assert.rejects(database.query(`select * from public.${relname} limit 1`), /permission denied/)
          );
        }
        const ownerOnly = OWNER_ONLY_TABLES.has(relname);
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          assert.equal(
            await hasPrivilege(database, "service_role", relname, privilege),
            !ownerOnly,
            `service_role ${ownerOnly ? "must not have" : "has no"} ${privilege} on public.${relname}: fix the grants in the migration`
          );
        }
      }
    } finally {
      if (database !== db) await database.close();
    }
  });
}

test("public functions are service_role only (unless listed above)", { skip }, async () => {
  const fns = await rows(
    `select p.oid::regprocedure::text as sig, p.proname, p.prosecdef, p.proconfig
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f'`
  );
  assert.ok(fns.length > 0);
  for (const f of fns) {
    const [{ anon, authed, service }] = await rows(
      `select has_function_privilege('anon', $1::regprocedure, 'EXECUTE') as anon,
              has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') as authed,
              has_function_privilege('service_role', $1::regprocedure, 'EXECUTE') as service`,
      [f.sig]
    );
    if (!CLIENT_CALLABLE_FUNCTIONS.has(f.proname)) {
      assert.equal(anon, false, `anon can execute ${f.sig}`);
      assert.equal(authed, false, `authenticated can execute ${f.sig}`);
    }
    assert.equal(service, !OWNER_ONLY_FUNCTIONS.has(f.proname), `service_role EXECUTE on ${f.sig}`);
    if (f.prosecdef) {
      assert.ok(
        (f.proconfig ?? []).some((c) => c.startsWith("search_path=")),
        `SECURITY DEFINER ${f.sig} has no fixed search_path`
      );
    }
  }
});

test("only the latest signature of each write RPC exists", { skip }, async () => {
  for (const name of REQUIRED_RPCS) {
    const overloads = await rows(
      `select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = $1`,
      [name]
    );
    assert.equal(overloads.length, 1, `${name} overloads: ${overloads.map((o) => o.sig).join("; ")}`);
  }
});

test("browser roles cannot call write RPCs", { skip }, async () => {
  const venue = await createVenue([CHOPE]);
  const priceId = venue.beer_prices[0].id;
  for (const role of ["anon", "authenticated"]) {
    await asRole(role, role === "authenticated" ? USER_A : null, async () => {
      await assert.rejects(
        rows("select public.confirm_beer_price($1::uuid, $2::uuid)", [venue.venue.id, priceId]),
        /permission denied/
      );
      await assert.rejects(
        rows("select public.update_venue_and_prices(p_venue_id => $1::uuid, p_replace_prices => true, p_prices => '[]'::jsonb)", [
          venue.venue.id,
        ]),
        /permission denied/
      );
    });
  }
});

test("new prices get updated_at; existing rows were backfilled", { skip }, async () => {
  const venue = await createVenue([CHOPE, LATA]);
  for (const p of venue.beer_prices) assert.ok(p.updated_at, "updated_at missing on new price");
  const [{ missing }] = await rows("select count(*)::int as missing from public.beer_prices where updated_at is null");
  assert.equal(missing, 0);
});

test("replacing prices keeps the timestamp of unchanged prices and resets changed ones", { skip }, async () => {
  const venue = await createVenue([CHOPE, LATA]);
  const venueId = venue.venue.id;
  await rows("update public.beer_prices set updated_at = $2 where venue_id = $1", [venueId, OLD_TS]);

  const result = await updateVenue(venueId, {
    p_replace_prices: true,
    p_prices: [CHOPE, { ...LATA, price_brl: 9 }],
  });
  assert.equal(result.beer_prices.length, 2);
  const after = await pricesOf(venueId);
  const chope = after.find((p) => p.label === CHOPE.label);
  const lata = after.find((p) => p.label === LATA.label);
  assert.equal(new Date(chope.updated_at).toISOString(), new Date(OLD_TS).toISOString(), "unchanged price lost its timestamp");
  assert.ok(new Date(lata.updated_at) > new Date(OLD_TS), "changed price kept the old timestamp");
  assert.equal(lata.price, "9.00");

  // Edits that do not touch prices leave every price timestamp alone.
  await updateVenue(venueId, { p_update_happy_hour: true, p_has_happy_hour: true, p_happy_hour_details: "18h" });
  const again = await pricesOf(venueId);
  assert.deepEqual(
    again.map((p) => [p.id, new Date(p.updated_at).toISOString()]),
    after.map((p) => [p.id, new Date(p.updated_at).toISOString()])
  );
});

test("a changed volume counts as a changed price", { skip }, async () => {
  const venue = await createVenue([CHOPE]);
  await rows("update public.beer_prices set updated_at = $2 where venue_id = $1", [venue.venue.id, OLD_TS]);
  await updateVenue(venue.venue.id, { p_replace_prices: true, p_prices: [{ ...CHOPE, volume_ml: 500 }] });
  const [p] = await pricesOf(venue.venue.id);
  assert.ok(new Date(p.updated_at) > new Date(OLD_TS));
});

test("confirming a price bumps only that price", { skip }, async () => {
  const venue = await createVenue([CHOPE, LATA]);
  const venueId = venue.venue.id;
  await rows("update public.beer_prices set updated_at = $2 where venue_id = $1", [venueId, OLD_TS]);
  const target = (await pricesOf(venueId)).find((p) => p.label === CHOPE.label);

  const result = await confirmPrice(venueId, target.id);
  assert.ok(result, "confirm returned null for a current price");
  const after = await pricesOf(venueId);
  for (const p of after) {
    if (p.id === target.id) assert.ok(new Date(p.updated_at) > new Date(OLD_TS), "confirmed price not bumped");
    else assert.equal(new Date(p.updated_at).toISOString(), new Date(OLD_TS).toISOString(), "other price bumped");
  }
  const returned = result.beer_prices.find((p) => p.id === target.id);
  assert.ok(new Date(returned.updated_at) > new Date(OLD_TS), "payload does not reflect the confirmation");
});

test("stale, foreign and unknown ids cannot confirm anything", { skip }, async () => {
  const venue = await createVenue([CHOPE]);
  const other = await createVenue([LATA]);
  const venueId = venue.venue.id;
  const staleId = venue.beer_prices[0].id;

  await updateVenue(venueId, { p_replace_prices: true, p_prices: [{ ...CHOPE, price_brl: 14 }] });
  await rows("update public.beer_prices set updated_at = $1", [OLD_TS]);
  const snapshot = await rows("select id, updated_at from public.beer_prices order by id");

  assert.equal(await confirmPrice(venueId, staleId), null, "stale price id confirmed the replacement");
  assert.equal(await confirmPrice(venueId, other.beer_prices[0].id), null, "price of another venue confirmed");
  assert.equal(await confirmPrice(other.venue.id, (await pricesOf(venueId))[0].id), null, "cross-venue confirm");
  assert.equal(await confirmPrice("00000000-0000-4000-8000-0000000000ff", staleId), null);
  assert.deepEqual(await rows("select id, updated_at from public.beer_prices order by id"), snapshot);
});

test("invalid replacement is atomic: nothing changes", { skip }, async () => {
  const venue = await createVenue([CHOPE]);
  const venueId = venue.venue.id;
  const before = await pricesOf(venueId);
  const [venueBefore] = await rows("select * from public.venues where id = $1", [venueId]);

  for (const bad of [[{ ...CHOPE, price_brl: -1 }], [{ ...CHOPE, type: "barril" }], [CHOPE, { ...LATA, label: null }]]) {
    await assert.rejects(
      updateVenue(venueId, {
        p_update_happy_hour: true,
        p_has_happy_hour: true,
        p_happy_hour_details: "should roll back",
        p_replace_prices: true,
        p_prices: bad,
      })
    );
  }
  await assert.rejects(updateVenue(venueId, { p_replace_prices: true, p_prices: [] }), /non-empty/);
  assert.deepEqual(await pricesOf(venueId), before);
  assert.deepEqual(await rows("select * from public.venues where id = $1", [venueId]), [venueBefore]);
});

test("invalid creation leaves no orphan venue", { skip }, async () => {
  const [{ n: before }] = await rows("select count(*)::int as n from public.venues");
  await assert.rejects(createVenue([{ ...CHOPE, price_brl: -5 }]));
  await assert.rejects(createVenue([]));
  const [{ n: after }] = await rows("select count(*)::int as n from public.venues");
  assert.equal(after, before);
});

test("venue attributes: absent keys keep, JSON null clears, bad input rolls back", { skip }, async () => {
  const venue = await createVenue([CHOPE], {
    sql: `, p_attributes => '{"transmits_football": true, "opening_hours": {"mon": [["18:00", "23:00"]]}}'::jsonb`,
  });
  const venueId = venue.venue.id;
  assert.equal(venue.venue.transmits_football, true);
  assert.equal(venue.venue.accepts_reservations, null);
  assert.deepEqual(venue.venue.opening_hours, { mon: [["18:00", "23:00"]] });

  const kept = await updateVenue(venueId, { p_attributes: JSON.stringify({ accepts_reservations: false }) });
  assert.equal(kept.venue.transmits_football, true, "absent attribute overwrote the stored value");
  assert.equal(kept.venue.accepts_reservations, false);

  const cleared = await updateVenue(venueId, { p_attributes: JSON.stringify({ transmits_football: null, opening_hours: null }) });
  assert.equal(cleared.venue.transmits_football, null, "JSON null did not clear");
  assert.equal(cleared.venue.opening_hours, null);

  const [snapshot] = await rows("select * from public.venues where id = $1", [venueId]);
  const pricesBefore = await pricesOf(venueId);
  for (const bad of [{ transmits_football: "yes" }, { opening_hours: [] }, { is_admin: true }, []]) {
    await assert.rejects(
      updateVenue(venueId, {
        p_replace_prices: true,
        p_prices: [{ ...CHOPE, price_brl: 99 }],
        p_attributes: JSON.stringify(bad),
      }),
      /22023|attribute|json object/
    );
  }
  assert.deepEqual(await rows("select * from public.venues where id = $1", [venueId]), [snapshot]);
  assert.deepEqual(await pricesOf(venueId), pricesBefore);
  await assert.rejects(createVenue([CHOPE], { sql: `, p_attributes => '{"opening_hours": "24h"}'::jsonb` }));
});

test("attribute-free, price-free update does not mark the venue as edited", { skip }, async () => {
  const venue = await createVenue([CHOPE]);
  await rows("update public.venues set prices_unverified = false, last_edited_at = null where id = $1", [venue.venue.id]);
  const r = await updateVenue(venue.venue.id, {});
  assert.equal(r.venue.prices_unverified, false);
  assert.equal(r.venue.last_edited_at, null);
});

test("resubmitting identical prices and happy hour does not mark the venue as edited", { skip }, async () => {
  const venue = await createVenue([CHOPE, LATA]);
  const id = venue.venue.id;
  await rows("update public.venues set prices_unverified = false, last_edited_at = null where id = $1", [id]);
  const same = await updateVenue(id, {
    p_update_happy_hour: true,
    p_has_happy_hour: false,
    p_replace_prices: true,
    p_prices: [LATA, CHOPE],
  });
  assert.equal(same.venue.prices_unverified, false);
  assert.equal(same.venue.last_edited_at, null);
  const changed = await updateVenue(id, { p_update_happy_hour: true, p_has_happy_hour: true, p_happy_hour_details: "18h" });
  assert.equal(changed.venue.prices_unverified, true);
  assert.notEqual(changed.venue.last_edited_at, null);

  // Attributes follow the same rule.
  const attributes = { transmits_football: true, opening_hours: { mon: [{ open: "18:00", close: "23:00" }] } };
  await updateVenue(id, { p_attributes: JSON.stringify(attributes) });
  await rows("update public.venues set prices_unverified = false, last_edited_at = null where id = $1", [id]);
  const resent = await updateVenue(id, { p_attributes: JSON.stringify({ ...attributes, has_outdoor_area: null }) });
  assert.equal(resent.venue.prices_unverified, false, "resending the same attributes is not an edit");
  assert.equal(resent.venue.last_edited_at, null);
  const cleared = await updateVenue(id, { p_attributes: JSON.stringify({ opening_hours: null }) });
  assert.equal(cleared.venue.prices_unverified, true);
});

test("unchanged prices keep their id; duplicates are matched one-to-one", { skip }, async () => {
  const venue = await createVenue([CHOPE, LATA]);
  const venueId = venue.venue.id;
  const ids = Object.fromEntries((await pricesOf(venueId)).map((p) => [p.label, p.id]));
  await updateVenue(venueId, { p_replace_prices: true, p_prices: [CHOPE, CHOPE, { ...LATA, price_brl: 10 }] });
  const after = await pricesOf(venueId);
  const chopes = after.filter((p) => p.label === CHOPE.label);
  assert.equal(chopes.length, 2, "duplicate incoming price collapsed");
  assert.equal(chopes.filter((p) => p.id === ids[CHOPE.label]).length, 1, "unchanged price lost its id");
  assert.ok(!after.some((p) => p.id === ids[LATA.label]), "changed price kept its old id");
  assert.equal(after.length, 3);
  // A confirmation for the kept id still works after the edit.
  assert.ok(await confirmPrice(venueId, ids[CHOPE.label]));
});

test("favorites and ratings: constraints, cascades, summaries", { skip }, async () => {
  const v1 = (await createVenue([CHOPE])).venue.id;
  const v2 = (await createVenue([CHOPE])).venue.id;
  await rows("insert into public.favorites (user_id, venue_id) values ($1, $2), ($3, $2)", [USER_A, v1, USER_B]);
  await assert.rejects(rows("insert into public.favorites (user_id, venue_id) values ($1, $2)", [USER_A, v1]), /duplicate/);
  for (const score of [0, 6]) {
    await assert.rejects(
      rows("insert into public.ratings (user_id, venue_id, score) values ($1, $2, $3)", [USER_A, v2, score]),
      /check/
    );
  }
  await rows("insert into public.ratings (user_id, venue_id, score) values ($1, $2, 5), ($3, $2, 4), ($1, $4, 1)", [
    USER_A,
    v1,
    USER_B,
    v2,
  ]);
  await assert.rejects(
    rows("insert into public.ratings (user_id, venue_id, score) values ($1, $2, 3)", [USER_A, v1]),
    /duplicate/
  );
  const summaries = await asRole("service_role", null, () =>
    rows("select venue_id, rating_avg::text as avg, rating_count from public.venue_rating_summaries($1::uuid[]) order by rating_count desc", [[v1, v2]])
  );
  assert.deepEqual(summaries, [
    { venue_id: v1, avg: "4.5", rating_count: 2 },
    { venue_id: v2, avg: "1.0", rating_count: 1 },
  ]);
  const onlyV2 = await asRole("service_role", null, () =>
    rows("select venue_id from public.venue_rating_summaries($1::uuid[])", [[v2]])
  );
  assert.deepEqual(onlyV2, [{ venue_id: v2 }]);

  // Browser roles get nothing even for their own rows (no policies).
  await asRole("authenticated", USER_A, () =>
    assert.rejects(rows("select * from public.ratings where user_id = auth.uid()"), /permission denied/)
  );

  await rows("delete from public.venues where id = $1", [v1]);
  const [{ f, r }] = await rows(
    "select (select count(*)::int from public.favorites where venue_id = $1) as f, (select count(*)::int from public.ratings where venue_id = $1) as r",
    [v1]
  );
  assert.deepEqual({ f, r }, { f: 0, r: 0 });
  await rows("delete from auth.users where id = $1", [USER_B]);
  const [{ n }] = await rows("select count(*)::int as n from public.favorites where user_id = $1", [USER_B]);
  assert.equal(n, 0);
  await rows("insert into auth.users (id, email) values ($1, 'b@example.test')", [USER_B]);
});

test("the API's role can add, change, list and remove favorites and ratings", { skip }, async () => {
  const venueId = (await createVenue([CHOPE])).venue.id;
  // The same statements PostgREST runs for src/lib/handlers/social.ts.
  await asRole("service_role", null, async () => {
    for (let i = 0; i < 2; i++) {
      await rows("insert into public.favorites (user_id, venue_id) values ($1, $2) on conflict (user_id, venue_id) do nothing", [USER_A, venueId]);
    }
    for (const score of [3, 5]) {
      await rows(
        `insert into public.ratings (user_id, venue_id, score, updated_at) values ($1, $2, $3, now())
         on conflict (user_id, venue_id) do update set score = excluded.score, updated_at = excluded.updated_at`,
        [USER_A, venueId, score]
      );
    }
    const listed = await rows(
      `select v.id from public.favorites f join public.venues v on v.id = f.venue_id
         left join public.beer_prices p on p.venue_id = v.id
       where f.user_id = $1 and f.venue_id = $2`,
      [USER_A, venueId]
    );
    assert.deepEqual(listed, [{ id: venueId }]);
    assert.deepEqual(await rows("select score from public.ratings where user_id = $1 and venue_id = $2", [USER_A, venueId]), [{ score: 5 }]);
    for (const table of ["favorites", "ratings"]) {
      const gone = await rows(`delete from public.${table} where user_id = $1 and venue_id = $2 returning venue_id`, [USER_A, venueId]);
      assert.equal(gone.length, 1, table);
    }
  });
});

test("update of a missing venue returns null and writes nothing", { skip }, async () => {
  const [{ n: before }] = await rows("select count(*)::int as n from public.beer_prices");
  const r = await updateVenue("00000000-0000-4000-8000-0000000000ee", { p_replace_prices: true, p_prices: [CHOPE] });
  assert.equal(r, null);
  const [{ n: after }] = await rows("select count(*)::int as n from public.beer_prices");
  assert.equal(after, before);
});

test("upgrade from 004 to 005 backfills updated_at from created_at", { skip }, async () => {
  const index = migrationFiles.findIndex((f) => f.startsWith("005_"));
  const old = await openMigratedDb(index);
  try {
    await old.exec(`
      insert into public.venues (id, name, lat, lng, source) values ('10000000-0000-4000-8000-000000000001', 'Antigo', -22, -47, 'osm');
      insert into public.beer_prices (venue_id, type, label, price_brl, created_at)
        values ('10000000-0000-4000-8000-000000000001', 'chope', 'Chope', 10, '${OLD_TS}');
    `);
    await old.exec(readMigration(migrationFiles[index]));
    const [p] = (await old.query("select created_at, updated_at from public.beer_prices")).rows;
    assert.equal(new Date(p.updated_at).toISOString(), new Date(OLD_TS).toISOString());
    const [v] = (await old.query("select * from public.venues")).rows;
    for (const col of ["transmits_football", "accepts_reservations", "has_outdoor_area", "opening_hours"]) {
      assert.ok(col in v, `venues.${col} missing after upgrade`);
      assert.equal(v[col], null, `venues.${col} is not unknown (null) for existing rows`);
    }
  } finally {
    await old.close();
  }
});

test("only a signed-in price correction clears needs_review; anonymous edits, same prices, attributes or confirmation do not", { skip }, async () => {
  const venue = await createVenue([CHOPE, LATA]);
  const venueId = venue.venue.id;
  const flag = () => asRole("service_role", null, () => rows("select public.flag_venue_for_review($1::uuid)", [venueId]));
  const needsReview = async () =>
    (await rows("select needs_review from public.venues where id = $1", [venueId]))[0].needs_review;

  await flag();
  await updateVenue(venueId, { p_replace_prices: true, p_prices: [LATA, CHOPE], p_edited_by: USER_A });
  assert.equal(await needsReview(), true, "re-saving the same prices is not a correction");
  await updateVenue(venueId, { p_attributes: JSON.stringify({ transmits_football: true }), p_edited_by: USER_A });
  assert.equal(await needsReview(), true, "attribute edits do not answer a price report");
  await confirmPrice(venueId, (await pricesOf(venueId))[0].id);
  assert.equal(await needsReview(), true, "confirming does not clear a report");

  await updateVenue(venueId, { p_replace_prices: true, p_prices: [{ ...CHOPE, price_brl: 12.51 }, LATA] });
  assert.equal(await needsReview(), true, "an anonymous edit must not hide a report");

  await updateVenue(venueId, { p_replace_prices: true, p_prices: [{ ...CHOPE, price_brl: 13 }, LATA], p_edited_by: USER_A });
  assert.equal(await needsReview(), false, "changed price clears the report");
  await flag();
  await updateVenue(venueId, { p_replace_prices: true, p_prices: [LATA], p_edited_by: USER_A });
  assert.equal(await needsReview(), false, "removing a price is a correction too");
});

// --- 006: edit history and undo ------------------------------------------------------------------

/** What a visitor sees of a venue, without ids and dates. */
async function shown(venueId, database = db) {
  const query = async (sql) => (await database.query(sql, [venueId])).rows;
  return {
    details: (
      await query(
        `select has_happy_hour, happy_hour_details, transmits_football, accepts_reservations, has_outdoor_area, opening_hours
         from public.venues where id = $1`
      )
    )[0],
    prices: await query(
      "select type, label, price_brl::text as price, volume_ml from public.beer_prices where venue_id = $1 order by label, price_brl"
    ),
  };
}

/** Database clock, with a pause on both sides so that no edit shares the instant. */
async function moment() {
  await new Promise((r) => setTimeout(r, 5));
  const [{ t }] = await rows("select clock_timestamp()::text as t");
  await new Promise((r) => setTimeout(r, 5));
  return t;
}

const restore = async (venueId, at) =>
  (await rows("select public.restore_venue($1::uuid, $2::timestamptz) as r", [venueId, at]))[0].r;

test("restore_venue puts prices, happy hour, attributes and hours back to any moment, and can itself be undone", { skip }, async () => {
  const other = (await createVenue([CHOPE])).venue.id;
  const id = (await createVenue([CHOPE, LATA])).venue.id;
  await rows("update public.beer_prices set updated_at = $2 where venue_id = $1", [id, OLD_TS]);
  await updateVenue(id, {
    p_update_happy_hour: true,
    p_has_happy_hour: true,
    p_happy_hour_details: "17h às 19h",
    p_attributes: JSON.stringify({ transmits_football: true, opening_hours: { fri: [{ open: "18:00", close: "02:00" }] } }),
  });
  const good = await shown(id);
  const t1 = await moment();

  await updateVenue(id, {
    p_update_happy_hour: true,
    p_has_happy_hour: false,
    p_replace_prices: true,
    p_prices: [{ ...CHOPE, price_brl: 1 }, LATA],
    p_attributes: JSON.stringify({ transmits_football: false, has_outdoor_area: true, opening_hours: null }),
  });
  const second = await shown(id);
  const t2 = await moment();
  await updateVenue(id, { p_replace_prices: true, p_prices: [{ type: "outro", label: "x", price_brl: 499, volume_ml: null }] });
  const third = await shown(id);
  const t3 = await moment();
  const otherBefore = await shown(other);

  const payload = await restore(id, t1);
  assert.deepEqual(await shown(id), good);
  assert.equal(payload.beer_prices.length, 2, "returns the restored venue");
  for (const p of await pricesOf(id)) {
    assert.equal(new Date(p.updated_at).toISOString(), new Date(OLD_TS).toISOString(), "a restored price keeps its date");
  }
  const t4 = await moment();

  await restore(id, t3);
  assert.deepEqual(await shown(id), third, "undoes the restore");
  await moment();
  await restore(id, t2);
  assert.deepEqual(await shown(id), second, "a moment between two edits");
  await moment();
  await restore(id, t4);
  assert.deepEqual(await shown(id), good, "a moment after a restore");
  assert.deepEqual(await shown(other), otherBefore, "other venues are untouched");

  // The app keeps working on a restored venue.
  const [price] = await pricesOf(id);
  assert.ok(await confirmPrice(id, price.id));
  await updateVenue(id, { p_replace_prices: true, p_prices: [CHOPE] });
  assert.equal((await shown(id)).prices.length, 1);
});

test("restore_venue refuses moments it has no history for and unknown venues", { skip }, async () => {
  const id = (await createVenue([CHOPE])).venue.id;
  const before = await shown(id);
  await assert.rejects(restore(id, "2020-01-01"), /180 days/);
  await assert.rejects(restore(id, null), /180 days/);
  assert.deepEqual(await shown(id), before);
  assert.equal(await restore("00000000-0000-4000-8000-0000000000ee", await moment()), null);
});

test("the query in docs/deploy.md undoes anonymous edits only, on venues that already existed", { skip }, async () => {
  const doc = readFileSync(new URL("../../docs/deploy.md", import.meta.url), "utf8");
  const sql = doc.match(/select v\.name, public\.restore_venue\(v\.id, [\s\S]*?;/)?.[0];
  assert.ok(sql, "query not found in docs/deploy.md");

  const edited = (await createVenue([CHOPE])).venue.id;
  const corrected = (await createVenue([CHOPE])).venue.id;
  const since = await moment();
  const added = (await createVenue([CHOPE])).venue.id;
  const wrong = { p_replace_prices: true, p_prices: [{ ...CHOPE, price_brl: 1 }] };
  await updateVenue(edited, wrong);
  await updateVenue(added, wrong);
  await updateVenue(corrected, { ...wrong, p_edited_by: USER_A });

  await db.exec(sql.replaceAll(/timestamptz '[^']+'/g, `timestamptz '${since}'`));
  assert.equal((await pricesOf(edited))[0].price, "12.50");
  assert.equal((await pricesOf(corrected))[0].price, "1.00", "a signed-in edit stays");
  assert.equal((await pricesOf(added))[0].price, "1.00", "a venue added later has nothing to go back to");
});

test("history: no author ids, survives a deleted venue, forgets versions after 180 days", { skip }, async () => {
  const id = (await createVenue([CHOPE])).venue.id;
  await updateVenue(id, { p_update_happy_hour: true, p_has_happy_hour: true, p_edited_by: USER_A });
  await updateVenue(id, { p_replace_prices: true, p_prices: [LATA], p_edited_by: USER_A });
  const history = () => rows("select kind, old_row from public.venue_history where venue_id = $1 order by id", [id]);
  assert.deepEqual((await history()).map((h) => h.kind), ["details", "price"]);
  assert.ok(!JSON.stringify(await history()).includes(USER_A));

  // Neither a confirmation nor re-sending the same data is a new version.
  await confirmPrice(id, (await pricesOf(id))[0].id);
  await updateVenue(id, { p_update_happy_hour: true, p_has_happy_hour: true, p_replace_prices: true, p_prices: [LATA] });
  assert.equal((await history()).length, 2);

  await rows("delete from public.venues where id = $1", [id]);
  assert.equal((await history()).length, 3, "the last prices of a deleted venue are kept");

  await rows("update public.venue_history set changed_at = now() - interval '181 days' where venue_id = $1", [id]);
  const next = (await createVenue([CHOPE])).venue.id;
  await updateVenue(next, { p_replace_prices: true, p_prices: [LATA] });
  assert.equal((await history()).length, 0);
});

test("upgrade from 005 to 006 keeps every row and records edits from then on", { skip }, async () => {
  const index = migrationFiles.findIndex((f) => f.startsWith("006_"));
  const old = await openMigratedDb(index, "legacy");
  try {
    const id = "10000000-0000-4000-8000-000000000001";
    await old.exec(`
      insert into public.venues (id, name, lat, lng, source) values ('${id}', 'Antigo', -22, -47, 'osm');
      insert into public.beer_prices (venue_id, type, label, price_brl) values ('${id}', 'chope', 'Chope', 10);
    `);
    const everything = () =>
      old.query("select to_jsonb(v) as v, to_jsonb(p) as p from public.venues v join public.beer_prices p on p.venue_id = v.id");
    const before = (await everything()).rows;
    await old.exec(readMigration(migrationFiles[index]));
    assert.deepEqual((await everything()).rows, before);
    await asRoleIn(old, "service_role", null, () =>
      old.query("select public.update_venue_and_prices(p_venue_id => $1::uuid, p_replace_prices => true, p_prices => $2::jsonb)", [
        id,
        JSON.stringify([LATA]),
      ])
    );
    const [h] = (await old.query("select kind, old_row ->> 'label' as label from public.venue_history")).rows;
    assert.deepEqual(h, { kind: "price", label: "Chope" });
  } finally {
    await old.close();
  }
});

test("rate limits: a refused request adds no counters and leaves the other limits alone", { skip }, async () => {
  const hit = async (ip, venue) => {
    const checks = [
      { bucket: "venue_update_ip", key_hash: ip, max_hits: 10, window_seconds: 600 },
      { bucket: "venue_update_ip_venue", key_hash: `${ip}|${venue}`, max_hits: 3, window_seconds: 600 },
    ];
    return (
      await asRole("service_role", null, () =>
        rows("select public.consume_write_rate_limits($1::jsonb) as r", [JSON.stringify(checks)])
      )
    )[0].r;
  };
  const counters = async () => (await rows("select count(*)::int as n from public.write_rate_limits"))[0].n;
  const before = await counters();

  let allowed = 0;
  for (let i = 0; i < 50; i++) if ((await hit("a", i)).allowed) allowed++;
  assert.equal(allowed, 10);
  assert.equal((await counters()) - before, 11, "one per IP plus one per bar that was really edited");

  const same = [];
  for (let i = 0; i < 5; i++) same.push((await hit("b", "x")).allowed);
  assert.deepEqual(same, [true, true, true, false, false]);
  const refused = await hit("b", "x");
  assert.ok(refused.retry_after_seconds > 590 && refused.retry_after_seconds <= 600);
  assert.equal((await hit("b", "y")).allowed, true, "another bar is still allowed");

  await db.exec("update public.write_rate_limits set reset_at = now() - interval '1 second'");
  assert.equal((await hit("a", 1)).allowed, true, "the window restarts");
});

test("the SQL in docs/deploy.md stops every write that is rate-limited, and turns it back on", { skip }, async () => {
  const doc = readFileSync(new URL("../../docs/deploy.md", import.meta.url), "utf8");
  const statement = (verb) => {
    const found = doc.match(new RegExp(`^${verb} execute on function public\\.consume_write_rate_limits.*;`, "m"));
    assert.ok(found, `${verb} statement not found in docs/deploy.md`);
    return found[0];
  };
  const consume = () =>
    asRole("service_role", null, () =>
      rows(`select public.consume_write_rate_limits('[{"bucket":"t","key_hash":"k","max_hits":9,"window_seconds":60}]'::jsonb) as r`)
    );
  await db.exec(statement("revoke"));
  try {
    await assert.rejects(consume(), /permission denied/);
    await asRole("service_role", null, () => rows("select count(*) from public.venues"));
  } finally {
    await db.exec(statement("grant"));
  }
  assert.equal((await consume())[0].r.allowed, true);
});
