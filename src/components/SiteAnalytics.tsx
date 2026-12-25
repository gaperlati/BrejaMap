"use client";

import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { stripUrlSecrets } from "@/lib/analytics-privacy";

/**
 * Cookieless page views and Web Vitals; only active on Vercel when enabled in the dashboard.
 * A client component because `beforeSend` is a function (the layout is a server component).
 */
export function SiteAnalytics() {
  return (
    <>
      <Analytics beforeSend={stripUrlSecrets} />
      <SpeedInsights beforeSend={stripUrlSecrets} />
    </>
  );
}
