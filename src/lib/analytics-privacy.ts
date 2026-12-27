/**
 * What Vercel Web Analytics and Speed Insights may see of the address: origin and path only.
 * E-mail-link and Google redirect logins come back with the session tokens in the URL fragment,
 * and both scripts report the full address of the page.
 * Free of React imports so it can be tested with `node --test`.
 */

/** `beforeSend` for both products: drops the query string and the fragment from the event's URL. */
export function stripUrlSecrets<T extends { url: string }>(event: T): T {
  return { ...event, url: event.url.split(/[?#]/, 1)[0] };
}
