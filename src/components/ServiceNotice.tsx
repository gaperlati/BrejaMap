"use client";

interface ServiceNoticeProps {
  retrying: boolean;
  onRetry: () => void;
}

/** Shown while the bars can't be loaded because of a problem on our side (e.g. database down). */
export function ServiceNotice({ retrying, onRetry }: ServiceNoticeProps) {
  return (
    <div
      role="alert"
      className="flex flex-none flex-wrap items-center gap-x-4 gap-y-2 border-b border-amber-500/40 bg-amber-950 px-4 py-3"
    >
      <div className="min-w-0 flex-1 basis-56">
        <p className="font-semibold text-amber-200">BrejaMap temporariamente indisponível</p>
        <p className="text-sm text-stone-300">
          Não conseguimos carregar os bares. O problema é nosso, não da sua conexão. Tente de novo mais tarde.
        </p>
      </div>
      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="shrink-0 rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-stone-950 transition hover:bg-amber-400 disabled:opacity-60"
      >
        {retrying ? "Tentando..." : "Tentar de novo"}
      </button>
    </div>
  );
}
