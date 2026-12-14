"use client";

import { useEffect, useRef, useState } from "react";
import type { LoversRoomStatePayload } from "@loupgarou/shared";
import { SOCKET_EVENTS } from "@loupgarou/shared";
import { emitWithAck } from "@/lib/socket";
import { useResetOnReconnect } from "@/lib/useResetOnReconnect";

/**
 * 14 déc. 2026 — Cupidon's couple chat. Only rendered for the two lovers,
 * during the night, while both are alive (the server only ever pushes
 * LOVERS_ROOM_STATE to them then — see apps/server/src/socket/loversRoom.ts).
 * The room payload carries the couple's whole history, so earlier nights'
 * messages are still here after a page reload.
 */
export function LoversChat({ room, myId }: { room: LoversRoomStatePayload; myId: string }) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useResetOnReconnect(() => {
    setSending(false);
  });

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [room.messages.length]);

  const partner = room.members.find((m) => m.id !== myId);

  async function send() {
    const text = draft.trim();
    if (!text || sending) return;
    setSendError(null);
    setSending(true);
    try {
      await emitWithAck(SOCKET_EVENTS.LOVERS_CHAT_SEND, { message: text });
      setDraft(""); // cleared only once the server confirmed
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Échec de l'envoi. Réessayez.");
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="card border-pink-400/40 space-y-3">
      <h3 className="font-display text-pink-300 flex items-center gap-2 flex-wrap">
        💘 Chat des amoureux
        {partner && <span className="text-xs text-night-600 font-body">(avec {partner.nickname})</span>}
      </h3>
      <div ref={listRef} className="h-40 overflow-y-auto space-y-1 bg-night-950/50 rounded-lg p-2 text-sm">
        {room.messages.length === 0 && (
          <p className="text-night-600 italic">Personne d&apos;autre ne voit ce chat. Il n&apos;est ouvert que la nuit.</p>
        )}
        {room.messages.map((m, i) => (
          <p key={`${m.timestamp}-${i}`} className="break-words">
            <span className={`font-medium ${m.playerId === myId ? "text-gold-300" : "text-pink-300"}`}>
              {m.playerId === myId ? "Vous" : m.nickname}:
            </span>{" "}
            {m.message}
          </p>
        ))}
      </div>
      {sendError && <p className="text-xs text-blood-300">{sendError}</p>}
      <div className="flex gap-2">
        <input
          className="input"
          value={draft}
          maxLength={500}
          disabled={sending}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send()}
          placeholder="Écrire à votre amoureux·se…"
        />
        <button className="btn-primary disabled:opacity-40" onClick={send} disabled={sending || !draft.trim()}>
          {sending ? "…" : "Envoyer"}
        </button>
      </div>
    </section>
  );
}
