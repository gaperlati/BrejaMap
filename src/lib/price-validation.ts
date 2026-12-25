/**
 * Validation of beer prices coming from clients or from the menu-photo extraction.
 * Free of Next.js imports so it can be tested with `node --test`.
 */

import type { BeerPrice, BeerType } from "../types";
import { cleanString } from "./clean-string";

export const ALLOWED_BEER_TYPES: BeerType[] = ["chope", "long_neck", "lata", "garrafa", "outro"];
export const MAX_BEER_PRICES = 20;
export const MAX_PRICE_LABEL_LEN = 60;
/** No beer in a bar costs less or more than this; anything outside is a typo or abuse. */
export const MIN_PRICE_BRL = 1;
export const MAX_PRICE_BRL = 500;
export const MAX_VOLUME_ML = 5000;

/**
 * Prices submitted by a form, or null when the list is empty, too long or has any invalid price.
 * Saving replaces the venue's whole price list, so silently skipping a bad row would delete it.
 */
export function parseBeerPrices(input: unknown): BeerPrice[] | null {
  if (!Array.isArray(input)) return null;
  const prices = sanitizeBeerPrices(input);
  return prices.length > 0 && prices.length === input.length ? prices : null;
}

/** Keeps only well-formed prices (menu-photo output); returns [] when nothing valid was sent. */
export function sanitizeBeerPrices(input: unknown): BeerPrice[] {
  if (!Array.isArray(input)) return [];
  return input.slice(0, MAX_BEER_PRICES).flatMap((p): BeerPrice[] => {
    if (!p || typeof p !== "object") return [];
    const raw = p as Record<string, unknown>;
    const type = raw.type as BeerType;
    if (!ALLOWED_BEER_TYPES.includes(type)) return [];
    const label = cleanString(raw.label, MAX_PRICE_LABEL_LEN + 1);
    // Rounded before the checks, so what is validated is what gets stored.
    const priceBRL = Math.round(Number(raw.priceBRL) * 100) / 100;
    const volumeMl = raw.volumeMl == null ? undefined : Number(raw.volumeMl);

    if (label.length < 1 || label.length > MAX_PRICE_LABEL_LEN) return [];
    if (!Number.isFinite(priceBRL) || priceBRL < MIN_PRICE_BRL || priceBRL > MAX_PRICE_BRL) return [];
    if (volumeMl != null && (!Number.isInteger(volumeMl) || volumeMl <= 0 || volumeMl > MAX_VOLUME_ML)) {
      return [];
    }
    return [{ type, label, priceBRL, ...(volumeMl != null ? { volumeMl } : {}) }];
  });
}
