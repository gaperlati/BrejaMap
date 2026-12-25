/**
 * Moderation handlers. Deny by default: only a confirmed e-mail listed in ADMIN_EMAILS
 * (server-only env) passes `isAdmin`; with ADMIN_EMAILS unset everyone gets 403.
 */

import { isUuid } from "../ids";
import { rowToVenue, type BeerPriceRow, type VenueRow } from "../venue-rows";
import { isAdmin } from "../write-guards";
import { forbidden, json, notConfigured, readJsonObject, requestUser, writesBlocked, type HandlerDeps } from "./common";

export const MAX_REVIEW_QUEUE = 100;

/** GET /api/admin/review-queue - Venues flagged for review, most recently edited first. */
export async function getReviewQueue(deps: HandlerDeps, request: Request): Promise<Response> {
  if (!deps.db) return notConfigured();
  const user = await requestUser(deps.db, request);
  if (user instanceof Response) return user;
  if (!isAdmin(user, deps.env)) return forbidden();

  const { data, error } = await deps.db
    .from("venues")
    .select("*, beer_prices(*)")
    .eq("needs_review", true)
    .order("last_edited_at", { ascending: false, nullsFirst: false })
    .limit(MAX_REVIEW_QUEUE);
  if (error) {
    console.error("Supabase review queue error:", error);
    return json({ error: "Failed to load review queue" }, 500);
  }
  type Row = VenueRow & { beer_prices: BeerPriceRow[] | null };
  const venues = ((data ?? []) as unknown as Row[]).map((row) => ({
    ...rowToVenue(row, row.beer_prices ?? []),
    lastEditedAt: row.last_edited_at ?? null,
  }));
  return json({ venues });
}

/** `lastEditedAt` as sent by the review queue: a timestamp, null (never edited) or invalid. */
function parseLastEditedAt(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

/**
 * POST /api/admin/venues/[id]/resolve { action, lastEditedAt } - "dismiss" clears needs_review
 * (prices stay "não verificados"); "verify" also clears prices_unverified (a moderator checked the
 * prices). `lastEditedAt` is the value from the queue: if the venue was edited since, nothing
 * changes and the answer is 409, so nobody approves prices they did not see.
 */
export async function resolveReview(deps: HandlerDeps, request: Request, venueId: string): Promise<Response> {
  const blocked = writesBlocked(deps.env);
  if (blocked) return blocked;
  if (!deps.db) return notConfigured();
  const user = await requestUser(deps.db, request);
  if (user instanceof Response) return user;
  if (!isAdmin(user, deps.env)) return forbidden();
  if (!isUuid(venueId)) return json({ error: "Invalid venue id" }, 400);

  const body = await readJsonObject(request);
  const action = body?.action;
  if (action !== "dismiss" && action !== "verify") return json({ error: "Invalid action" }, 400);
  const lastEditedAt = parseLastEditedAt(body?.lastEditedAt);
  if (lastEditedAt === undefined) return json({ error: "Invalid lastEditedAt" }, 400);

  const changes =
    action === "verify" ? { needs_review: false, prices_unverified: false } : { needs_review: false };
  const update = deps.db.from("venues").update(changes).eq("id", venueId);
  const { data, error } = await (
    lastEditedAt === null ? update.is("last_edited_at", null) : update.eq("last_edited_at", lastEditedAt)
  ).select("id");
  if (error) {
    console.error("Supabase resolve review error:", error);
    return json({ error: "Failed to resolve" }, 500);
  }
  if (data && data.length > 0) return json({ ok: true });

  const current = await deps.db.from("venues").select("id").eq("id", venueId).maybeSingle();
  if (current.error) {
    console.error("Supabase resolve review error:", current.error);
    return json({ error: "Failed to resolve" }, 500);
  }
  return current.data
    ? json({ error: "Venue was edited since the queue was loaded" }, 409)
    : json({ error: "Venue not found" }, 404);
}
