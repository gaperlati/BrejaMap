"use client";

import { useEffect, useRef } from "react";

/** Cloudflare Turnstile site key (public). Unset: no CAPTCHA is shown. */
export const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() || null;

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type Turnstile = {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      language: string;
      theme: "dark";
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
    }
  ): string;
  remove(widgetId: string): void;
};

const turnstile = () => (window as Window & { turnstile?: Turnstile }).turnstile;

let scriptPromise: Promise<Turnstile> | null = null;

function loadTurnstile(): Promise<Turnstile> {
  const ready = turnstile();
  if (ready) return Promise.resolve(ready);
  scriptPromise ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    const fail = () => {
      script.remove();
      scriptPromise = null;
      reject(new Error("Turnstile unavailable"));
    };
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => {
      const api = turnstile();
      if (api) resolve(api);
      else fail();
    };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return scriptPromise;
}

type Props = {
  siteKey: string;
  /** The token to send to Supabase, or null when there is none (loading, expired, failed). */
  onToken: (token: string | null) => void;
  onUnavailable: () => void;
};

/** Tokens work once: change the `key` of this component to get a new one. */
export function CaptchaWidget({ siteKey, onToken, onUnavailable }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onTokenRef = useRef(onToken);
  const onUnavailableRef = useRef(onUnavailable);
  onTokenRef.current = onToken;
  onUnavailableRef.current = onUnavailable;

  useEffect(() => {
    let widgetId: string | null = null;
    let active = true;
    onTokenRef.current(null);
    loadTurnstile().then(
      (api) => {
        if (!active || !containerRef.current) return;
        widgetId = api.render(containerRef.current, {
          sitekey: siteKey,
          language: "pt-br",
          theme: "dark",
          callback: (token) => onTokenRef.current(token),
          "expired-callback": () => onTokenRef.current(null),
          "error-callback": () => onTokenRef.current(null),
        });
      },
      () => {
        if (active) onUnavailableRef.current();
      }
    );
    return () => {
      active = false;
      if (widgetId != null) turnstile()?.remove(widgetId);
    };
  }, [siteKey]);

  return <div ref={containerRef} className="min-h-[65px]" />;
}
