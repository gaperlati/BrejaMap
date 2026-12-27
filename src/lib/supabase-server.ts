/**
 * Server-side Supabase client for API routes.
 * Uses SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (never expose service role to the client).
 */

import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!url || !serviceRoleKey) {
  console.warn(
    "Supabase: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set for API routes. Map data will be empty."
  );
}

/** Past this, a database that doesn't answer counts as down instead of leaving the visitor waiting. */
const SUPABASE_TIMEOUT_MS = 8000;

const fetchWithTimeout: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(SUPABASE_TIMEOUT_MS) });

export const supabase =
  url && serviceRoleKey
    ? createClient(url, serviceRoleKey, { auth: { persistSession: false }, global: { fetch: fetchWithTimeout } })
    : null;
