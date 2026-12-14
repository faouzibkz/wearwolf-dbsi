"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 14 déc. 2026 — "who is watching" indicator, shown to everyone in the game
 * (players, admin, spectators) as soon as at least one person spectates.
 *
 * Deliberately out of the way: a small floating pill in the bottom-right
 * corner (fixed, so it never pushes the game layout around), sitting above
 * the phone's home-indicator area. Tap it to open the list of names; tap it
 * again, tap ✕, tap anywhere else or press Escape to close.
 */
export function SpectatorIndicator({ names }: { names: string[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Last spectator left while the list was open: close it.
  useEffect(() => {
    if (names.length === 0) setOpen(false);
  }, [names.length]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (names.length === 0) return null;

  return (
    <div
      ref={rootRef}
      className="fixed right-3 z-40 flex flex-col items-end gap-2"
      style={{ bottom: "calc(0.75rem + env(safe-area-inset-bottom, 0px))" }}
    >
      {open && (
        <div
          role="dialog"
          aria-label="Spectateurs"
          className="w-56 max-w-[calc(100vw-1.5rem)] rounded-xl border border-night-600 bg-night-900/95 shadow-xl backdrop-blur px-3 py-2 animate-fade-in"
        >
          <div className="flex items-center justify-between gap-2 mb-1">
            <p className="text-xs uppercase tracking-wide text-night-100/60">
              En spectateur ({names.length})
            </p>
            <button
              type="button"
              aria-label="Fermer"
              onClick={() => setOpen(false)}
              className="-mr-1 h-8 w-8 flex items-center justify-center rounded-full text-night-100/60 hover:text-night-100 hover:bg-night-800 touch-manipulation"
            >
              ✕
            </button>
          </div>
          <ul className="max-h-48 overflow-y-auto space-y-1 pb-1">
            {names.map((name) => (
              <li key={name} className="text-sm text-night-100/90 truncate">
                👁 {name}
              </li>
            ))}
          </ul>
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${names.length} spectateur${names.length > 1 ? "s" : ""}`}
        className="flex items-center gap-1.5 h-9 rounded-full border border-blood-500/50 bg-night-900/90 pl-2.5 pr-3 text-xs text-night-100/80 shadow-lg backdrop-blur touch-manipulation select-none active:scale-95 transition"
      >
        <span className="relative flex h-2.5 w-2.5">
          <span className="absolute inline-flex h-full w-full rounded-full bg-red-500 opacity-60 animate-ping" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
        </span>
        <span>Spectateur{names.length > 1 ? "s" : ""}</span>
        <span className="tabular-nums text-night-100/60">{names.length}</span>
      </button>
    </div>
  );
}
