"use client";

import type { PlayerPublic } from "@loupgarou/shared";
import { useLongPress } from "@/lib/useLongPress";
import { revealedRoleLabel } from "@/lib/roleLabel";

export function PlayerList({
  players,
  highlightId,
  selectable,
  selectedId,
  onSelect,
  disabledIds = [],
  // 19 août 2026 (§28) — off by default on purpose: the broadcast every
  // regular player receives already reports every alive player as
  // connected (see broadcast.ts's sanitizeForRoom), so this prop is a no-op
  // there regardless. Only the admin console (which receives the real,
  // un-sanitized state) passes this true — the admin genuinely needs to
  // see who's actually disconnected to manage the game; nobody else does.
  showConnectionStatus = false,
  // 14 déc. 2026 — admin console only: holding a name toggles the hidden
  // player mark (see ADMIN_TOGGLE_PLAYER_MARK), shown as a tiny dim dot.
  onLongPress,
  markedIds = [],
}: {
  players: PlayerPublic[];
  highlightId?: string | null;
  selectable?: boolean;
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  disabledIds?: string[];
  showConnectionStatus?: boolean;
  onLongPress?: (id: string) => void;
  markedIds?: string[];
}) {
  const bindLongPress = useLongPress((id) => onLongPress?.(id));
  return (
    <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2">
      {players.map((p) => {
        const disabled = disabledIds.includes(p.id) || !p.isAlive;
        const clickable = selectable && !disabled;
        return (
          <li
            key={p.id}
            {...(onLongPress ? bindLongPress(p.id) : {})}
            onClick={() => clickable && onSelect?.(p.id)}
            className={[
              "rounded-lg border px-3 py-2 text-sm flex items-center justify-between gap-2 transition",
              "select-none touch-manipulation [&_*]:pointer-events-none",
              p.isAlive ? "border-night-600 bg-night-800/70" : "border-night-700 bg-night-900/40 opacity-60",
              highlightId === p.id ? "ring-2 ring-gold-400" : "",
              selectedId === p.id ? "border-blood-400 bg-blood-500/20" : "",
              clickable ? "cursor-pointer hover:border-gold-400/60 active:scale-[0.98] active:border-gold-400" : "",
            ].join(" ")}
          >
            <span className="flex flex-col min-w-0">
              <span className={`truncate ${!p.isAlive ? "line-through" : ""}`}>{p.nickname}</span>
              {p.revealedRoleId && (
                <span className="text-xs text-blood-300 truncate">
                  💀 {revealedRoleLabel(p.revealedRoleId, p.revealedWasHeritier)}
                </span>
              )}
            </span>
            <span className="flex items-center gap-1 shrink-0">
              {p.isChef && <span title="Chef du village">👑</span>}
              {markedIds.includes(p.id) && <span className="w-1 h-1 rounded-full bg-night-100/40" aria-hidden />}
              {showConnectionStatus && !p.isConnected && p.isAlive && (
                <span className="text-xs text-night-600" title="Déconnecté">
                  ⚡
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
