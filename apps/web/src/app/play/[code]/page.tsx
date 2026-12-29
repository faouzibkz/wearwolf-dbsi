"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  ROLE_METADATA,
  SOCKET_EVENTS,
  type AfterlifeChatMessagePayload,
  type AfterlifeRoomStatePayload,
  type BarbieRevealResultPayload,
  type EndGameStats,
  type GameStatePublic,
  type LoupVertGuessPromptPayload,
  type MvpResultPayload,
  type MvpStatePayload,
  type NightPromptPayload,
  type NightStepStatePayload,
  type NotificationPayload,
  type PrivateRoleStatePayload,
  type ReplayStartedPayload,
  type RoleAssignedPayload,
  type RoleId,
  type WolfRoomStatePayload,
  type WolfChatMessagePayload,
  type LoversChatMessagePayload,
  type LoversRoomStatePayload,
  type SpectatorJoinResult,
} from "@loupgarou/shared";
import { emitWithAck, getSocket } from "@/lib/socket";
import { startClockSync } from "@/lib/serverClock";
import {
  loadAdminSession,
  loadPlayerSession,
  loadSpectatorSession,
  savePlayerSession,
  type PlayerSession,
} from "@/lib/session";
import {
  playChefFanfare,
  playDeathBell,
  playMorningRooster,
  playNightHowl,
  playVictoryFanfare,
  playYourTurnChime,
} from "@/lib/soundEffects";
import { RoleCard } from "@/components/RoleCard";
import { RoleIcon } from "@/components/RoleIcon";
import { PlayerList } from "@/components/PlayerList";
import { CountdownTimer } from "@/components/CountdownTimer";
import { NightPromptPanel } from "@/components/NightPromptPanel";
import { LoupVertGuessPanel } from "@/components/LoupVertGuessPanel";
import { BarbiePowerPanel } from "@/components/BarbiePowerPanel";
import { BarbieRevealOverlay } from "@/components/BarbieRevealOverlay";
import { LiveVoteList } from "@/components/LiveVoteList";
import { WolfChat } from "@/components/WolfChat";
import { LoversChat } from "@/components/LoversChat";
import { AfterlifeChat } from "@/components/AfterlifeChat";
import { EndGamePanel } from "@/components/EndGamePanel";
import { SpectatorIndicator } from "@/components/SpectatorIndicator";
import { revealedRoleLabel } from "@/lib/roleLabel";
//import { NotesButton } from "@/components/NotesButton";
//import { RoleCompositionButton } from "@/components/RoleCompositionButton";

/**
 * Cahier de charge #2 §17.2 — Night presentation. Per-role "wake up" flavor
 * text for the SEQUENTIAL night step banner, replacing a generic
 * "{displayName} agit…" with the same kind of narration the cahier de
 * charge's own examples used ("🛡️ Le Salvateur se réveille"). Purely
 * cosmetic — every role's actual eligibility/prompt logic is untouched;
 * this is only ever read from the step banner in the "NIGHT" case below.
 * The wolf pack (LOUP_GAROU + LOUP_BLANC + LOUP_VERT) always shares one
 * merged step when more than one of them is in play (see NightSequencer.ts
 * server-side), hence the dedicated multi-role phrasing rather than a
 * per-role lookup for that case.
 */
const NIGHT_WAKE_TEXT: Partial<Record<RoleId, string>> = {
  CUPIDON: "💘 Cupidon se réveille…",
  HERITIER: "🧬 L'Héritier se réveille…",
  PARIEUR: "🎲 Le Parieur se réveille…",
  MOWGLI: "🌿 Mowgli se réveille…",
  SALVATEUR: "🛡️ Le Salvateur se réveille…",
  ALIEN: "👽 L'Alien se réveille…",
  VOYANTE: "🔮 La Voyante se réveille…",
  LOUP_GAROU: "🐺 Les Loups-garous se réveillent…",
  LOUP_BLANC: "🐺 Le Loup blanc se réveille…",
  LOUP_VERT: "🐺 Le Loup vert se réveille…",
  SORCIERE: "🧙‍♀️ La Sorcière se réveille…",
  CORBEAU: "🐦‍⬛ Le Corbeau se réveille…",
  PRETRE: "✝️ Le Prêtre se réveille…",
};

const WOLF_TEAM_ROLE_IDS: RoleId[] = ["LOUP_GAROU", "LOUP_BLANC", "LOUP_VERT"];

function describeNightStep(roleIds: RoleId[]): string {
  if (roleIds.length > 1 && roleIds.every((id) => WOLF_TEAM_ROLE_IDS.includes(id))) {
    return "🐺 Les Loups se réveillent…";
  }
  if (roleIds.length === 1) {
    return NIGHT_WAKE_TEXT[roleIds[0]!] ?? `${ROLE_METADATA[roleIds[0]!].displayName} agit…`;
  }
  // Defensive fallback — not expected today (every current multi-role step
  // is the wolf pack, handled above), but never worth crashing the UI over
  // a future role sharing a step in some new way.
  return `${roleIds.map((id) => ROLE_METADATA[id].displayName).join(" & ")} agissent…`;
}

export default function PlayPage() {
  const params = useParams<{ code: string }>();
  const router = useRouter();
  const code = params.code.toUpperCase();

  const [session, setSession] = useState<PlayerSession | null>(null);
  // 14 déc. 2026 — true when this tab watches the game as a spectator (no
  // seat: `session` then holds an empty playerId, so `me` is always null and
  // every action panel below stays hidden — they're all gated on `me`).
  const [isSpectator, setIsSpectator] = useState(false);
  const [state, setState] = useState<GameStatePublic | null>(null);
  const [role, setRole] = useState<RoleId | null>(null);
  const [wolfTeammates, setWolfTeammates] = useState<{ id: string; nickname: string }[]>([]);
  const [prompt, setPrompt] = useState<NightPromptPayload | null>(null);
  // Cahier de charge #2 §17.1 — SEQUENTIAL night mode only. Null in
  // SIMULTANEOUS mode: the server never emits NIGHT_STEP_STATE there (see
  // GameEngine.isSequentialNightMode()), so this stays exactly what it was
  // before this feature existed for every game that hasn't opted in.
  const [nightStepState, setNightStepState] = useState<NightStepStatePayload | null>(null);
  const [loupVertGuessPrompt, setLoupVertGuessPrompt] = useState<LoupVertGuessPromptPayload | null>(null);
  const [loupVertStolenPrompt, setLoupVertStolenPrompt] = useState<NightPromptPayload | null>(null);
  const [privateRoleState, setPrivateRoleState] = useState<PrivateRoleStatePayload>({});
  const [barbieReveal, setBarbieReveal] = useState<BarbieRevealResultPayload | null>(null);
  const [chasseurTargets, setChasseurTargets] = useState<string[] | null>(null);
  const [chefSuccessionTargets, setChefSuccessionTargets] = useState<string[] | null>(null);
  const [wolfRoom, setWolfRoom] = useState<WolfRoomStatePayload | null>(null);
  const [wolfMessages, setWolfMessages] = useState<WolfChatMessagePayload[]>([]);
  // 14 déc. 2026 — Cupidon's couple chat. The server pushes the full history
  // with every LOVERS_ROOM_STATE (night only), so this never needs merging.
  const [loversRoom, setLoversRoom] = useState<LoversRoomStatePayload | null>(null);
  // Cahier de charge #2 §17.3 — null for every still-alive player (the
  // server never pushes AFTERLIFE_ROOM_STATE to them, see
  // GameEngine.getAfterlifeMemberIds), and unlike wolfRoom this persists
  // across every phase once populated, not just NIGHT.
  const [afterlifeRoom, setAfterlifeRoom] = useState<AfterlifeRoomStatePayload | null>(null);
  const [afterlifeMessages, setAfterlifeMessages] = useState<AfterlifeChatMessagePayload[]>([]);
  const [notifications, setNotifications] = useState<NotificationPayload[]>([]);
  const [endStats, setEndStats] = useState<unknown>(null);
  const [mvpState, setMvpState] = useState<MvpStatePayload | null>(null);
  const [mvpResult, setMvpResult] = useState<MvpResultPayload | null>(null);
  // Set once, client-side only (localStorage isn't available during SSR —
  // same reason `session` itself is only ever populated inside the effect
  // below, not at render time). Non-null exactly when this same browser is
  // ALSO running the admin dashboard for this game — i.e. the host is
  // playing from this very tab, which is what EndGamePanel's replay
  // buttons are gated on (see the "instant replay" feature: only the
  // original host can relaunch, and this is how a player tab proves it).
  const [hostToken, setHostToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 18 août 2026 — surfaced after a real test session: switching between
  // browser tabs (esp. on a phone) suspends the WebSocket, and a
  // submitAndConfirm() call made while it's down just sits there until the
  // 10s ack timeout fires — which LOOKS like "clicking Confirm does
  // nothing" if the player has already looked away by the time the small
  // error text renders. Tracking connection state explicitly lets every
  // action panel show *why* up front (disable the button, say "reconnecting")
  // instead of letting the player click into a guaranteed-to-fail window.
  const [socketConnected, setSocketConnected] = useState(true);
  const [showRoleDetail, setShowRoleDetail] = useState(false);
  const [confirmingChefSkip, setConfirmingChefSkip] = useState(false);
  // Ids already announced from the CURRENT lastDeaths list. That list grows
  // within one phase (two admin removals, a vote then a Chasseur shot…), so
  // only the newcomers get a notification — never the whole list again.
  const announcedDeathsRef = useRef<Set<string>>(new Set());
  const soundEnabledRef = useRef<boolean>(true);
  const prevPhaseRef = useRef<GameStatePublic["phase"] | null>(null);
  const prevRoleRef = useRef<RoleId | null>(null);
  const prevDayVoteVoterRef = useRef<string | null>(null);

  useEffect(() => {
    const stored = loadPlayerSession(code);
    // 14 déc. 2026 — no seat in this game, but this browser chose to watch
    // it (join page's "spectate?" popup): spectator mode.
    const spectatorSession = stored ? null : loadSpectatorSession(code);
    if (!stored && !spectatorSession) {
      router.replace(`/join?code=${code}`);
      return;
    }
    const spectating = !stored;
    const myPlayerId = stored?.playerId ?? "";
    setIsSpectator(spectating);
    setSession(stored ?? { gameCode: code, playerId: "", reconnectToken: "", nickname: spectatorSession!.name });

    const adminSession = loadAdminSession();
    if (adminSession && adminSession.gameCode === code) {
      setHostToken(adminSession.hostToken);
    }

    const socket = getSocket();
    startClockSync();

    async function reconnect() {
      setSocketConnected(true);
      if (spectating) {
        try {
          const result = await emitWithAck<SpectatorJoinResult>(SOCKET_EVENTS.SPECTATOR_JOIN, { gameCode: code });
          // Has a seat after all (e.g. was a player on another device): use it.
          if ("alreadyPlayer" in result) router.replace(`/join?code=${code}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Impossible de regarder cette partie.");
        }
        return;
      }
      try {
        await emitWithAck(SOCKET_EVENTS.PLAYER_RECONNECT, {
          gameCode: code,
          playerId: stored!.playerId,
          reconnectToken: stored!.reconnectToken,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Reconnexion impossible.");
      }
    }
    reconnect();
    socket.on("connect", reconnect);
    function handleDisconnect() {
      setSocketConnected(false);
    }
    socket.on("disconnect", handleDisconnect);

    socket.on(SOCKET_EVENTS.GAME_STATE, (s: GameStatePublic) => {
      // Belt and braces: only ever render THIS page's game.
      if (s.code.toUpperCase() !== code) return;
      setState(s);
      if (s.phase !== "NIGHT") {
        setPrompt(null);
        setLoupVertGuessPrompt(null);
        setLoupVertStolenPrompt(null);
        setNightStepState(null);
      }
      soundEnabledRef.current = s.soundEffectsEnabled;

      if (s.phase !== prevPhaseRef.current) {
        if (s.phase === "NIGHT") playNightHowl(soundEnabledRef.current);
        else if (s.phase === "MORNING") playMorningRooster(soundEnabledRef.current);
        else if (s.phase === "CHEF_REVEAL") playChefFanfare(soundEnabledRef.current);
        prevPhaseRef.current = s.phase;
      }

      const newDeaths = s.lastDeaths.filter((d) => !announcedDeathsRef.current.has(d.playerId));
      if (newDeaths.length > 0) {
        for (const d of newDeaths) announcedDeathsRef.current.add(d.playerId);
        playDeathBell(soundEnabledRef.current);
        const deathNotifications: NotificationPayload[] = newDeaths.map((d) => ({
          type: "INFO",
          message: d.diedOfGrief
            ? `💔 ${d.nickname} meurt de chagrin — il/elle était ${revealedRoleLabel(d.roleId, d.wasHeritier)}.`
            : `☠️ ${d.nickname} est mort(e) — il/elle était ${revealedRoleLabel(d.roleId, d.wasHeritier)}.`,
        }));
        setNotifications((prev) => [...prev.slice(-4), ...deathNotifications]);
      } else if (s.lastDeaths.length === 0) {
        announcedDeathsRef.current = new Set();
      }

      // Day vote is a strict one-voter-at-a-time turn queue (DayVoteQueue.ts)
      // with a real per-voter timeout that silently skips anyone who
      // doesn't act in time — a player not looking at their screen the
      // instant their turn starts could previously miss it with zero
      // warning ("sometimes can't vote" feedback). Fire an audible +
      // in-app cue exactly once, the instant the turn actually becomes
      // theirs (not on every GAME_STATE re-broadcast while it's still
      // their turn).
      if (
        s.phase === "DAY_VOTE" &&
        s.dayVoteCurrentVoterId &&
        s.dayVoteCurrentVoterId === myPlayerId &&
        s.dayVoteCurrentVoterId !== prevDayVoteVoterRef.current
      ) {
        playYourTurnChime(soundEnabledRef.current);
        setNotifications((prev) => [
          ...prev.slice(-4),
          { type: "INFO", message: "🗳️ C'est votre tour de voter !" },
        ]);
      }
      prevDayVoteVoterRef.current = s.dayVoteCurrentVoterId ?? null;
    });
    socket.on(SOCKET_EVENTS.ROLE_ASSIGNED, (payload: RoleAssignedPayload) => {
      // A role change mid-game (currently only: Loup Vert stealing this
      // player's power on night 2+, which instantly demotes them to
      // VILLAGEOIS) means any night prompt already on screen was built for
      // a power this player no longer has — drop it immediately instead of
      // leaving a stale "heal/poison/inspect" UI up that would just error
      // out if they tried to use it.
      if (prevRoleRef.current !== null && prevRoleRef.current !== payload.roleId) {
        setPrompt(null);
      }
      prevRoleRef.current = payload.roleId;
      setRole(payload.roleId);
      setWolfTeammates(payload.wolfTeammates ?? []);
    });
    socket.on(SOCKET_EVENTS.NIGHT_PROMPT, (payload: NightPromptPayload) => setPrompt(payload));
    socket.on(SOCKET_EVENTS.NIGHT_STEP_STATE, (payload: NightStepStatePayload) => setNightStepState(payload));
    socket.on(SOCKET_EVENTS.LOUP_VERT_GUESS_PROMPT, (payload: LoupVertGuessPromptPayload) =>
      setLoupVertGuessPrompt(payload),
    );
    socket.on(SOCKET_EVENTS.LOUP_VERT_STOLEN_POWER_PROMPT, (payload: NightPromptPayload) =>
      setLoupVertStolenPrompt(payload),
    );
    socket.on(SOCKET_EVENTS.PRIVATE_ROLE_STATE, (payload: PrivateRoleStatePayload) =>
      setPrivateRoleState(payload),
    );
    socket.on(SOCKET_EVENTS.BARBIE_REVEAL_RESULT, (payload: BarbieRevealResultPayload) =>
      setBarbieReveal(payload),
    );
    socket.on(SOCKET_EVENTS.CHASSEUR_PROMPT, (payload: { eligibleTargetIds: string[] }) =>
      setChasseurTargets(payload.eligibleTargetIds),
    );
    socket.on(SOCKET_EVENTS.CHEF_SUCCESSION_PROMPT, (payload: { eligibleSuccessorIds: string[] }) =>
      setChefSuccessionTargets(payload.eligibleSuccessorIds),
    );
    socket.on(SOCKET_EVENTS.WOLF_ROOM_STATE, (payload: WolfRoomStatePayload) => setWolfRoom(payload));
    socket.on(SOCKET_EVENTS.WOLF_CHAT_MESSAGE, (payload: WolfChatMessagePayload) =>
      setWolfMessages((prev) => [...prev, payload]),
    );
    socket.on(SOCKET_EVENTS.LOVERS_ROOM_STATE, (payload: LoversRoomStatePayload) => setLoversRoom(payload));
    socket.on(SOCKET_EVENTS.LOVERS_CHAT_MESSAGE, (payload: LoversChatMessagePayload) =>
      setLoversRoom((prev) => (prev ? { ...prev, messages: [...prev.messages, payload] } : prev)),
    );
    socket.on(SOCKET_EVENTS.AFTERLIFE_ROOM_STATE, (payload: AfterlifeRoomStatePayload) =>
      setAfterlifeRoom(payload),
    );
    socket.on(SOCKET_EVENTS.AFTERLIFE_CHAT_MESSAGE, (payload: AfterlifeChatMessagePayload) =>
      setAfterlifeMessages((prev) => [...prev, payload]),
    );
    socket.on(SOCKET_EVENTS.NOTIFICATION, (payload: NotificationPayload) =>
      setNotifications((prev) => [...prev.slice(-4), payload]),
    );
    // Server-side idle/abandoned sweep (see socket/idleCleanup.ts) just
    // purged this game entirely — nothing left to reconnect to. Reuses the
    // same full-screen `error` state as a failed reconnect, since the
    // outcome for this tab is identical either way: show why, offer a way
    // back to /join.
    socket.on(SOCKET_EVENTS.GAME_CLOSED, (payload: { message: string }) => {
      setError(payload.message);
    });
    socket.on(SOCKET_EVENTS.GAME_ENDED, (payload: { stats: EndGameStats }) => {
      setEndStats(payload.stats);
      // Fresh game, fresh MVP vote - clear any leftover state from a
      // previous game this same tab might have shown (shouldn't normally
      // happen, but costs nothing to guard against).
      setMvpState(null);
      setMvpResult(null);
      playVictoryFanfare(soundEnabledRef.current, payload.stats.winner);
    });
    socket.on(SOCKET_EVENTS.MVP_STATE, (payload: MvpStatePayload) => setMvpState(payload));
    socket.on(SOCKET_EVENTS.MVP_RESULT, (payload: MvpResultPayload) => setMvpResult(payload));
    // Instant replay (see EndGamePanel): every OTHER carried-over player
    // gets pushed their new identity here — the host who actually clicked
    // replay gets theirs directly from the REPLAY_REQUEST ack instead, see
    // EndGamePanel's own handler, so this only ever fires for passengers.
    socket.on(SOCKET_EVENTS.REPLAY_STARTED, (payload: ReplayStartedPayload) => {
      savePlayerSession({
        gameCode: payload.gameCode,
        playerId: payload.playerId,
        reconnectToken: payload.reconnectToken,
        nickname: stored?.nickname ?? "",
      });
      router.replace(`/play/${payload.gameCode}`);
    });

    return () => {
      if (spectating) emitWithAck(SOCKET_EVENTS.SPECTATOR_LEAVE, {}).catch(() => {});
      socket.off("connect", reconnect);
      socket.off("disconnect", handleDisconnect);
      socket.off(SOCKET_EVENTS.GAME_STATE);
      socket.off(SOCKET_EVENTS.ROLE_ASSIGNED);
      socket.off(SOCKET_EVENTS.NIGHT_PROMPT);
      socket.off(SOCKET_EVENTS.NIGHT_STEP_STATE);
      socket.off(SOCKET_EVENTS.LOUP_VERT_GUESS_PROMPT);
      socket.off(SOCKET_EVENTS.LOUP_VERT_STOLEN_POWER_PROMPT);
      socket.off(SOCKET_EVENTS.PRIVATE_ROLE_STATE);
      socket.off(SOCKET_EVENTS.BARBIE_REVEAL_RESULT);
      socket.off(SOCKET_EVENTS.CHASSEUR_PROMPT);
      socket.off(SOCKET_EVENTS.CHEF_SUCCESSION_PROMPT);
      socket.off(SOCKET_EVENTS.WOLF_ROOM_STATE);
      socket.off(SOCKET_EVENTS.WOLF_CHAT_MESSAGE);
      socket.off(SOCKET_EVENTS.LOVERS_ROOM_STATE);
      socket.off(SOCKET_EVENTS.LOVERS_CHAT_MESSAGE);
      socket.off(SOCKET_EVENTS.AFTERLIFE_ROOM_STATE);
      socket.off(SOCKET_EVENTS.AFTERLIFE_CHAT_MESSAGE);
      socket.off(SOCKET_EVENTS.NOTIFICATION);
      socket.off(SOCKET_EVENTS.GAME_CLOSED);
      socket.off(SOCKET_EVENTS.GAME_ENDED);
      socket.off(SOCKET_EVENTS.MVP_STATE);
      socket.off(SOCKET_EVENTS.MVP_RESULT);
      socket.off(SOCKET_EVENTS.REPLAY_STARTED);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);

  // Don't let an armed-but-unconfirmed "skip phase" button linger once the
  // phase actually changes underneath it (timer fired, someone else acted).
  useEffect(() => {
    setConfirmingChefSkip(false);
  }, [state?.phase]);

  if (error) {
    return (
      <main className="min-h-screen flex items-center justify-center text-center px-6">
        <div>
          <p className="text-blood-300 mb-4">{error}</p>
          <a className="btn-secondary" href="/join">
            Retour
          </a>
        </div>
      </main>
    );
  }

  if (!session || !state) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <p className="text-night-100/60 animate-pulse-slow">Connexion à la partie…</p>
      </main>
    );
  }

  const me = state.players.find((p) => p.id === session.playerId);

  return (
    <main className="min-h-screen px-4 py-6 max-w-3xl mx-auto space-y-6">
      <header className="flex items-center justify-between">
        <div>
          <p className="text-xs text-night-600 uppercase tracking-wide">Partie {state.code}</p>
          <h1 className="font-display text-xl text-gold-300 flex items-center gap-2 flex-wrap">
            {me?.isChef && "👑 "}
            {isSpectator ? <>👁 {session.nickname} — spectateur</> : session.nickname}
            {!isSpectator && !me?.isAlive && " (spectateur)"}
            {/* Persistent role badge: always visible from the moment the role
                is assigned, regardless of phase, so anyone who was AFK when
                the game started (or reconnects mid-game) can still check
                their own role at any time instead of relying on catching a
                one-time reveal moment. */}
            {role && (
              <button
                type="button"
                onClick={() => setShowRoleDetail((v) => !v)}
                className="flex items-center gap-1 rounded-full border border-gold-400/40 bg-night-800/80 px-2 py-0.5 text-xs font-normal text-gold-300 hover:border-gold-400/70"
                title="Voir mon rôle"
              >
                <span>
                  <RoleIcon roleId={role} />
                </span>
                <span>{ROLE_METADATA[role].displayName}</span>
              </button>
            )}
            {/* 14 déc. 2026 — Cupidon's couple: private to this screen only
                (PRIVATE_ROLE_STATE is per-player), never the partner's role. */}
            {!isSpectator && privateRoleState.lover && (
              <span
                className="rounded-full border border-pink-400/40 bg-night-800/80 px-2 py-0.5 text-xs font-normal text-pink-300"
                title="Votre amoureux·se — si l'un meurt, l'autre meurt de chagrin"
              >
                💘 {privateRoleState.lover.partnerNickname}
              </span>
            )}
            {/* 14 déc. 2026 — the Héritier's secret model, only while he still is the Héritier. */}
            {!isSpectator && role === "HERITIER" && privateRoleState.heritierModel && (
              <span
                className="rounded-full border border-emerald-400/40 bg-night-800/80 px-2 py-0.5 text-xs font-normal text-emerald-300"
                title="Votre modèle — à sa mort, vous héritez de son rôle"
              >
                🧬 {privateRoleState.heritierModel.nickname}
              </span>
            )}
            {/* 29 déc. 2026 — the Parieur's own score, on his screen only. */}
            {!isSpectator && role === "PARIEUR" && privateRoleState.parieurBets && (
              <span
                className="rounded-full border border-gold-400/40 bg-night-800/80 px-2 py-0.5 text-xs font-normal text-gold-300"
                title="Paris gagnés / nécessaires pour gagner"
              >
                🎲 {privateRoleState.parieurBets.won}/{privateRoleState.parieurBets.needed}
              </span>
            )}
            {!isSpectator && !privateRoleState.lover && privateRoleState.cupidonCouple && (
              <span
                className="rounded-full border border-pink-400/40 bg-night-800/80 px-2 py-0.5 text-xs font-normal text-pink-300"
                title="Le couple que vous avez formé"
              >
                💘 {privateRoleState.cupidonCouple.map((c) => c.nickname).join(" & ")}
              </span>
            )}
          </h1>
        </div>
        <CountdownTimer endsAt={state.phaseEndsAt} />
      </header>

      {isSpectator && (
        <p className="-mt-4 text-xs text-night-100/50">
          Vous regardez la partie en direct, sans voir les rôles.{" "}
          <a href="/" className="underline hover:text-night-100/80">
            Quitter
          </a>
        </p>
      )}

      {/* 18 août 2026 (§27) — the game auto-pauses (freezes every countdown,
          no auto-skip) the instant the player it's currently waiting on
          disconnects, instead of silently timing them out. Without this
          banner that just looks like a frozen screen to everyone else — this
          makes the wait, and why, visible instead of confusing. Distinct
          from an admin's own manual pause (isPausedForDisconnect is false in
          that case), which isn't called out specially here.

          19 août 2026 (§28) — deliberately NEVER names the player. It used
          to (via state.disconnectPausedPlayerId, resolved to a nickname
          here), and a real game reported that this let everyone watch whose
          name showed up as "reconnecting" — which, since this only ever
          fires while it's specifically that player's turn, told the whole
          table which role was currently acting. The server now sends every
          player a fully anonymous isPausedForDisconnect boolean instead
          (see broadcast.ts's sanitizeForRoom) — this banner can say a pause
          is happening, never who for. */}
      {state.paused && state.isPausedForDisconnect && (
        <div className="rounded-lg border border-gold-400/40 bg-night-800/80 px-3 py-2 text-center text-sm text-gold-300">
          ⏸ En pause — un·e joueur·se a un problème de connexion. La partie reprendra automatiquement dès son
          retour.
        </div>
      )}

      {/* 29 déc. 2026 — anonymous warning, shown to everyone for as long as it's true. */}
      {state.parieurOneBetAway && (
        <div className="rounded-lg border border-blood-400/50 bg-blood-500/10 px-3 py-2 text-center text-sm text-blood-300">
          🎲 Le Parieur n&apos;est plus qu&apos;à un pari de la victoire !
        </div>
      )}

      {role && showRoleDetail && (
        <div onClick={() => setShowRoleDetail(false)} className="cursor-pointer">
          <RoleCard roleId={role} compact teammates={wolfTeammates} />
        </div>
      )}

      {/* Chef's own manual "skip to next phase" — a self-serve equivalent of
          the admin's skip button, scoped live to whoever currently holds
          state.chefId (so it correctly transfers on succession and
          disappears the instant the Chef dies). Excluded from LOBBY/ENDED
          (nothing to skip). */}
      {me?.isAlive &&
        state.chefId === me.id &&
        state.phase !== "LOBBY" &&
        state.phase !== "ENDED" && (
          <div className="flex justify-center items-center gap-2">
            {!confirmingChefSkip ? (
              <button
                type="button"
                onClick={() => setConfirmingChefSkip(true)}
                className="btn-secondary text-xs px-3 py-1.5"
              >
                👑 Passer à la phase suivante
              </button>
            ) : (
              <>
                <span className="text-xs text-night-100/70">
                  Faire avancer la partie pour tout le monde ?
                </span>
                <button
                  type="button"
                  className="btn-primary text-xs px-3 py-1.5"
                  onClick={async () => {
                    setConfirmingChefSkip(false);
                    const { emitWithAck } = await import("@/lib/socket");
                    try {
                      await emitWithAck(SOCKET_EVENTS.CHEF_FORCE_NEXT_PHASE, {});
                    } catch (err) {
                      setNotifications((prev) => [
                        ...prev.slice(-4),
                        {
                          type: "INFO",
                          message: err instanceof Error ? err.message : "Action impossible pour le moment.",
                        },
                      ]);
                    }
                  }}
                >
                  Confirmer
                </button>
                <button
                  type="button"
                  className="btn-secondary text-xs px-3 py-1.5"
                  onClick={() => setConfirmingChefSkip(false)}
                >
                  Annuler
                </button>
              </>
            )}
          </div>
        )}

      {notifications.length > 0 && (
        <div className="space-y-1">
          {notifications.map((n, i) => (
            <div key={i} className="text-xs text-center text-gold-300/80 animate-fade-in">
              {n.message}
            </div>
          ))}
        </div>
      )}

      {barbieReveal && <BarbieRevealOverlay result={barbieReveal} onDone={() => setBarbieReveal(null)} />}

      <SpectatorIndicator names={state.spectators ?? []} />

      {/* Cahier de charge #2 §17.3 — persistent across every phase (unlike
          the wolf room, which only ever appears inside the NIGHT case
          below): once dead, a player keeps this chat available for the
          rest of the game, on top of whatever phase-specific view they're
          also seeing (read-only from here on — the "(spectateur)" label
          next to their name above already reflects this). Withheld while a
          death-triggered action is still pending (Chasseur's revenge shot,
          Chef succession) — Afterlife's allPlayers payload includes every
          real roleId, so a Chasseur must finish choosing his target BEFORE
          seeing that, not while/before he decides. */}
      {!me?.isAlive && afterlifeRoom && !chasseurTargets && !chefSuccessionTargets && (
        <AfterlifeChat room={afterlifeRoom} messages={afterlifeMessages} />
      )}

      {/* Feature 7 — private, server-synced notes, available to every
          player through every phase of the whole game. Hidden once the
          game's ended: the server purges notes right at GAME_ENDED, so
          there's nothing left to jot down or read at that point. */}

      {/*  {!endStats && <NotesButton />}
      Player-requested feature (17 août 2026): the role roster used to
          only ever be announced out loud by the admin at game start — easy
          to miss. Available from the moment roles are actually assigned
          (state.roleComposition is null during LOBBY, see GameEngine's own
          doc comment) through the rest of the game, not just at that one
          moment, so a player who missed the announcement can check anytime.
           {!endStats && state.roleComposition && <RoleCompositionButton composition={state.roleComposition} />}
          */}


      {endStats ? (
        <EndGamePanel
          stats={endStats}
          myPlayerId={session.playerId}
          mvpState={mvpState}
          mvpResult={mvpResult}
          gameCode={code}
          hostToken={isSpectator ? null : hostToken}
          readOnly={isSpectator}
        />
      ) : (
        <PhaseView
          key={state.phase}
          state={state}
          me={me ?? null}
          role={role}
          wolfTeammates={wolfTeammates}
          prompt={prompt}
          nightStepState={nightStepState}
          loupVertGuessPrompt={loupVertGuessPrompt}
          loupVertStolenPrompt={loupVertStolenPrompt}
          privateRoleState={privateRoleState}
          chasseurTargets={chasseurTargets}
          chefSuccessionTargets={chefSuccessionTargets}
          wolfRoom={wolfRoom}
          wolfMessages={wolfMessages}
          loversRoom={loversRoom}
          onClearPrompt={() => setPrompt(null)}
          onClearLoupVertGuess={() => setLoupVertGuessPrompt(null)}
          onClearLoupVertStolen={() => setLoupVertStolenPrompt(null)}
          onClearChasseur={() => setChasseurTargets(null)}
          onClearChefSuccession={() => setChefSuccessionTargets(null)}
          isConnected={socketConnected}
        />
      )}
    </main>
  );
}

function PhaseView({
  state,
  me,
  role,
  wolfTeammates,
  prompt,
  nightStepState,
  loupVertGuessPrompt,
  loupVertStolenPrompt,
  privateRoleState,
  chasseurTargets,
  chefSuccessionTargets,
  wolfRoom,
  wolfMessages,
  loversRoom,
  onClearPrompt,
  onClearLoupVertGuess,
  onClearLoupVertStolen,
  onClearChasseur,
  onClearChefSuccession,
  isConnected,
}: {
  state: GameStatePublic;
  me: GameStatePublic["players"][number] | null;
  role: RoleId | null;
  wolfTeammates: { id: string; nickname: string }[];
  prompt: NightPromptPayload | null;
  nightStepState: NightStepStatePayload | null;
  loupVertGuessPrompt: LoupVertGuessPromptPayload | null;
  loupVertStolenPrompt: NightPromptPayload | null;
  privateRoleState: PrivateRoleStatePayload;
  chasseurTargets: string[] | null;
  chefSuccessionTargets: string[] | null;
  wolfRoom: WolfRoomStatePayload | null;
  wolfMessages: WolfChatMessagePayload[];
  loversRoom: LoversRoomStatePayload | null;
  onClearPrompt: () => void;
  onClearLoupVertGuess: () => void;
  onClearLoupVertStolen: () => void;
  onClearChasseur: () => void;
  onClearChefSuccession: () => void;
  /** 18 août 2026 — threaded down to every action panel; see socketConnected in PlayPage. */
  isConnected: boolean;
}) {
  // Reset whenever the phase changes (the parent remounts this component
  // with a `key={state.phase}`, but keeping this here too is cheap and
  // makes the intent obvious).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmingAlienNightfall, setConfirmingAlienNightfall] = useState(false);
  // Shared by the two death-triggered pickers below (Chasseur's revenge
  // shot, Chef succession) — never rendered at the same time, so one pair
  // of state is enough. 17/08/2026: both used to fire-and-forget with no
  // error handling at all — the exact same "looks like nothing happened"
  // class of bug the Prêtre/night-action fix addressed elsewhere, just
  // never extended to these two. See NightPromptPanel's submitAndConfirm
  // for the pattern this mirrors.
  const [actionSubmitting, setActionSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (chasseurTargets) {
    return (
      <section className="card">
        <h2 className="font-display text-lg text-blood-300 mb-3">🏹 Vous êtes mort(e) — Chasseur</h2>
        <p className="text-sm text-night-100/80 mb-3">Choisissez un joueur à emporter avec vous.</p>
        {actionError && <p className="text-xs text-blood-400 mb-2">{actionError}</p>}
        <PlayerList
          players={state.players.filter((p) => chasseurTargets.includes(p.id))}
          selectable
          selectedId={selectedId}
          disabledIds={actionSubmitting ? chasseurTargets : []}
          onSelect={async (targetId) => {
            setSelectedId(targetId);
            setActionError(null);
            setActionSubmitting(true);
            try {
              const { emitWithAck } = await import("@/lib/socket");
              await emitWithAck(SOCKET_EVENTS.CHASSEUR_SHOOT, { targetId });
              onClearChasseur();
            } catch (err) {
              setSelectedId(null);
              setActionError(err instanceof Error ? err.message : "Échec de l'envoi. Réessayez.");
            } finally {
              setActionSubmitting(false);
            }
          }}
        />
      </section>
    );
  }

  if (chefSuccessionTargets) {
    return (
      <section className="card">
        <h2 className="font-display text-lg text-gold-300 mb-3">👑 Vous étiez Chef du village</h2>
        <p className="text-sm text-night-100/80 mb-3">
          Avant de vous éteindre, désignez votre successeur à la tête du village.
        </p>
        {actionError && <p className="text-xs text-blood-400 mb-2">{actionError}</p>}
        <PlayerList
          players={state.players.filter((p) => chefSuccessionTargets.includes(p.id))}
          selectable
          selectedId={selectedId}
          disabledIds={actionSubmitting ? chefSuccessionTargets : []}
          onSelect={async (successorId) => {
            setSelectedId(successorId);
            setActionError(null);
            setActionSubmitting(true);
            try {
              const { emitWithAck } = await import("@/lib/socket");
              await emitWithAck(SOCKET_EVENTS.CHEF_SUCCESSION_CHOOSE, { successorId });
              onClearChefSuccession();
            } catch (err) {
              setSelectedId(null);
              setActionError(err instanceof Error ? err.message : "Échec de l'envoi. Réessayez.");
            } finally {
              setActionSubmitting(false);
            }
          }}
        />
      </section>
    );
  }

  switch (state.phase) {
    case "LOBBY":
      return (
        <section className="card text-center space-y-3">
          <p className="font-display text-lg">En attente du Maître du Jeu…</p>
          <p className="text-sm text-night-100/60">{state.players.length} joueur(s) dans le lobby</p>
          <PlayerList players={state.players} />
        </section>
      );

    case "CHEF_CANDIDACY":
      return (
        <section className="card space-y-3">
          <h2 className="font-display text-lg text-gold-300">Élection du Chef du village</h2>
          {role && <RoleCard roleId={role} compact teammates={wolfTeammates} />}
          <p className="text-sm text-night-100/70">
            {state.candidates.length}/3 candidats. {me && !me.isAlive ? "Vous êtes éliminé(e)." : ""}
          </p>
          {me?.isAlive && !state.candidates.includes(me.id) && state.candidates.length < 3 && (
            <button
              className="btn-primary w-full"
              onClick={async () => {
                const { emitWithAck } = await import("@/lib/socket");
                await emitWithAck(SOCKET_EVENTS.CHEF_VOLUNTEER, { playerId: me.id });
              }}
            >
              Se présenter comme Chef du village
            </button>
          )}
          <PlayerList players={state.players} highlightId={null} />
        </section>
      );

    case "CHEF_DEBATE": {
      const speaker = state.players.find((p) => p.id === state.currentSpeakerId);
      const isMyTurn = Boolean(me?.isAlive) && me?.id === state.currentSpeakerId;
      return (
        <section className="card space-y-3">
          <h2 className="font-display text-lg text-gold-300">Débat des candidats</h2>
          <p className="text-sm text-night-100/80">
            C&apos;est au tour de <strong className="text-gold-300">{speaker?.nickname ?? "…"}</strong> de
            s&apos;exprimer.
          </p>
          {isMyTurn && (
            <button
              className="btn-primary w-full"
              onClick={async () => {
                const { emitWithAck } = await import("@/lib/socket");
                await emitWithAck(SOCKET_EVENTS.CHEF_DEBATE_PASS_TURN, {});
              }}
            >
              Passer la parole
            </button>
          )}
          <ul className="space-y-1">
            {state.candidates.map((id) => {
              const c = state.players.find((p) => p.id === id);
              return (
                <li
                  key={id}
                  className={`px-3 py-2 rounded-lg border ${
                    id === state.currentSpeakerId
                      ? "border-gold-400 bg-gold-400/10 text-gold-300"
                      : "border-night-700 text-night-100/70"
                  }`}
                >
                  {c?.nickname}
                </li>
              );
            })}
          </ul>
        </section>
      );
    }

    case "CHEF_VOTE": {
      const iAmCandidate = me ? state.candidates.includes(me.id) : false;
      const candidatesList = state.players.filter((p) => state.candidates.includes(p.id));
      return (
        <section className="card space-y-3">
          <h2 className="font-display text-lg text-gold-300">Vote — Chef du village</h2>
          <p className="text-xs text-night-100/60 text-center">
            {iAmCandidate
              ? "Les candidats ne votent pas — voici le décompte en direct."
              : "Vote à main levée — touchez un candidat, puis touchez à nouveau pour confirmer."}
          </p>
          <LiveVoteList
            candidates={candidatesList}
            allPlayers={state.players}
            dayVotes={state.chefVotes}
            dayVoteTally={state.chefVoteTally}
            myId={me?.id ?? null}
            interactive={Boolean(me?.isAlive) && !iAmCandidate}
            onSelect={async (candidateId) => {
              const { emitWithAck } = await import("@/lib/socket");
              await emitWithAck(SOCKET_EVENTS.CHEF_VOTE_CAST, { candidateId });
            }}
            isConnected={isConnected}
          />
        </section>
      );
    }

    case "CHEF_REVEAL": {
      const chef = state.players.find((p) => p.isChef);
      return (
        <section className="card text-center py-10 animate-fade-in space-y-4">
          <p className="text-4xl">👑</p>
          <p className="font-display text-xl text-gold-300">
            {chef ? <>{chef.nickname} est élu(e) Chef du village !</> : "Un Chef du village a été désigné."}
          </p>
        </section>
      );
    }

    case "DAY_1_DISCUSSION":
    case "DAY_DISCUSSION": {
      const order = state.dayDiscussionOrder ?? [];
      const currentId = state.dayDiscussionCurrentSpeakerId;
      const currentIndex = currentId ? order.indexOf(currentId) : -1;
      const speaker = state.players.find((p) => p.id === currentId);
      const isMyTurn = Boolean(me?.isAlive) && me?.id === currentId;

      const canUseBarbie =
        role === "BARBIE" && Boolean(me?.isAlive) && Boolean(privateRoleState.barbiePowerAvailable);

      // The Alien alone sees this — his ability to cut discussion short and
      // force night to fall is completely invisible to everyone else at the
      // table, both before and after he uses it (see GameEngine.
      // triggerAlienNightfall's doc comment).
      const canForceNightfall = role === "ALIEN" && Boolean(privateRoleState.alienCanForceNightfall);

      return (
        <section className="space-y-4">
          {canUseBarbie && me && (
            <BarbiePowerPanel
              players={state.players}
              myId={me.id}
              onUse={async (targetId) => {
                const { emitWithAck } = await import("@/lib/socket");
                await emitWithAck(SOCKET_EVENTS.BARBIE_REVEAL_SUBMIT, { targetId });
              }}
              isConnected={isConnected}
            />
          )}
          {canForceNightfall && (
            <div className="card text-center space-y-2 border-2 border-purple-500/40">
              {!confirmingAlienNightfall ? (
                <button
                  type="button"
                  className="btn-secondary text-sm w-full"
                  onClick={() => setConfirmingAlienNightfall(true)}
                >
                  👽 Faire tomber la nuit
                </button>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-night-100/70">
                    Interrompre le débat et faire tomber la nuit maintenant, en secret ?
                  </p>
                  <div className="flex justify-center gap-2">
                    <button
                      type="button"
                      className="btn-primary text-xs px-3 py-1.5"
                      onClick={async () => {
                        setConfirmingAlienNightfall(false);
                        const { emitWithAck } = await import("@/lib/socket");
                        await emitWithAck(SOCKET_EVENTS.ALIEN_FORCE_NIGHTFALL, {});
                      }}
                    >
                      Confirmer
                    </button>
                    <button
                      type="button"
                      className="btn-secondary text-xs px-3 py-1.5"
                      onClick={() => setConfirmingAlienNightfall(false)}
                    >
                      Annuler
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          <div className="card text-center space-y-4">
          <h2 className="font-display text-lg text-gold-300">☀️ Discussion</h2>

          {speaker && (
            <div className="py-4 animate-fade-in" key={`${speaker.id}-${currentIndex}`}>
              <p className="text-xs text-night-100/60 uppercase tracking-wide mb-1">A la parole</p>
              <p className="font-display text-2xl text-gold-300">
                {speaker.isChef && "👑 "}
                {speaker.nickname}
              </p>
            </div>
          )}

          {isMyTurn && (
            <button
              className="btn-primary w-full"
              onClick={async () => {
                const { emitWithAck } = await import("@/lib/socket");
                await emitWithAck(SOCKET_EVENTS.DAY_DISCUSSION_PASS_TURN, {});
              }}
            >
              Passer la parole
            </button>
          )}

          <p className="text-xs text-night-100/50">
            {isMyTurn
              ? "C'est votre tour — parlez, puis passez la parole quand vous avez terminé."
              : "Débattez à voix haute pendant le tour de chacun."}
          </p>

          <ul className="space-y-1 text-left">
            {order.map((id, i) => {
              const p = state.players.find((pl) => pl.id === id);
              if (!p) return null;
              const status = i < currentIndex ? "done" : i === currentIndex ? "current" : "upcoming";
              return (
                <li
                  key={`${id}-${i}`}
                  className={`px-3 py-2 rounded-lg border flex items-center justify-between text-sm ${
                    status === "current"
                      ? "border-gold-400 bg-gold-400/10 text-gold-300"
                      : status === "done"
                        ? "border-night-800 text-night-100/30 line-through"
                        : "border-night-700 text-night-100/70"
                  }`}
                >
                  <span>
                    {p.isChef && "👑 "}
                    {p.nickname}
                  </span>
                  {status === "current" && <span className="text-xs">●</span>}
                </li>
              );
            })}
          </ul>
          </div>
        </section>
      );
    }

    case "NIGHT":
      return (
        <section className="space-y-4">
          <section className="card text-center space-y-2">
            <h2 className="font-display text-lg text-gold-300">🌙 Nuit {state.nightNumber}</h2>
            {/* Cahier de charge #2 §17.1 — SEQUENTIAL night mode only:
                nightStepState is null all game for a game that never
                opted in (see GameEngine.isSequentialNightMode()), so the
                original "Le village dort…" behavior is completely
                unchanged for every SIMULTANEOUS game. */}
            {nightStepState?.currentStepRoleIds ? (
              // key={stepIndex} re-triggers animate-fade-in on every step
              // change, not just once — the "🌙 La nuit tombe..." /
              // "🛡️ Le Salvateur se réveille" mise en scène from cahier de
              // charge #2 §17.2. Purely presentation: no server request is
              // made here, this just reacts to the NIGHT_STEP_STATE this
              // component already listens for.
              <div key={nightStepState.stepIndex} className="space-y-2 animate-fade-in">
                {nightStepState.stepIndex === 1 && (
                  <p className="text-sm text-night-100/50 italic">🌙 La nuit tombe sur le village…</p>
                )}
                <p className="text-xs text-night-600 uppercase tracking-wide">
                  Étape {nightStepState.stepIndex} / {nightStepState.totalSteps}
                </p>
                <p className="text-sm text-night-100/70">
                  {prompt ? "C'est votre tour…" : describeNightStep(nightStepState.currentStepRoleIds)}
                </p>
                <div className="flex justify-center">
                  <CountdownTimer endsAt={nightStepState.stepDeadlineAt} />
                </div>
              </div>
            ) : (
              !prompt && <p className="text-sm text-night-100/60 mt-2">Le village dort…</p>
            )}
          </section>
          {prompt && (
            <section className="card">
              <NightPromptPanel
                prompt={prompt}
                players={state.players}
                wolfRoom={wolfRoom}
                onPreview={(targetId) => {
                  // Fire-and-forget, real-time, every selection change —
                  // not worth an ack round trip or an error toast if one
                  // ever drops (see WolfTargetPreviewPayload's doc
                  // comment: purely a UI courtesy, never game logic).
                  void import("@/lib/socket").then(({ emitWithAck }) =>
                    emitWithAck(SOCKET_EVENTS.WOLF_TARGET_PREVIEW, { targetId }).catch(() => {}),
                  );
                }}
                onSubmit={async (actionType, targetId, guessedRoleId, secondTargetId) => {
                  const { emitWithAck } = await import("@/lib/socket");
                  await emitWithAck(SOCKET_EVENTS.NIGHT_ACTION_SUBMIT, {
                    actionType,
                    targetId,
                    guessedRoleId,
                    secondTargetId,
                  });
                  onClearPrompt();
                }}
                isConnected={isConnected}
              />
            </section>
          )}
          {/* Loup Vert's two extra, independent night actions — separate
              side-channel prompts, both possibly showing alongside his
              normal pack KILL_VOTE prompt above. Nobody but him ever sees
              these components. */}
          {loupVertGuessPrompt && (
            <LoupVertGuessPanel
              prompt={loupVertGuessPrompt}
              players={state.players}
              onSubmit={async (targetId, guessedRoleId) => {
                const { emitWithAck } = await import("@/lib/socket");
                await emitWithAck(SOCKET_EVENTS.LOUP_VERT_GUESS_SUBMIT, { targetId, guessedRoleId });
                onClearLoupVertGuess();
              }}
              isConnected={isConnected}
            />
          )}
          {loupVertStolenPrompt && (
            <section className="card border-2 border-blood-500/40">
              <h3 className="font-display text-blood-300 mb-2">🐺 Pouvoir emprunté</h3>
              <NightPromptPanel
                prompt={loupVertStolenPrompt}
                players={state.players}
                onSubmit={async (actionType, targetId) => {
                  const { emitWithAck } = await import("@/lib/socket");
                  await emitWithAck(SOCKET_EVENTS.LOUP_VERT_STOLEN_POWER_SUBMIT, { actionType, targetId });
                  onClearLoupVertStolen();
                }}
                isConnected={isConnected}
              />
            </section>
          )}
          {wolfRoom && <WolfChat room={wolfRoom} messages={wolfMessages} />}
          {/* 14 déc. 2026 — only ever pushed to the two lovers, only at night, only while both are alive. */}
          {loversRoom && me?.isAlive && loversRoom.members.some((m) => m.id === me.id) && (
            <LoversChat room={loversRoom} myId={me.id} />
          )}
        </section>
      );

    case "MORNING":
      return (
        <section className="card text-center py-10 animate-fade-in space-y-4">
          <p className="text-4xl">{state.lastMorningAnnouncement === "DEATH" ? "🔔" : "🐓"}</p>
          <p className="font-display text-xl text-gold-300">
            {state.lastMorningAnnouncement === "DEATH"
              ? "Quelqu'un est mort cette nuit."
              : "Personne n'est mort cette nuit."}
          </p>
          {state.lastDeaths.length > 0 && (
            <ul className="space-y-2">
              {state.lastDeaths.map((d) => (
                <li key={d.playerId} className="text-sm text-night-100/90">
                  <strong className="text-blood-300">{d.nickname}</strong> était{" "}
                  <span className="text-gold-300">{revealedRoleLabel(d.roleId, d.wasHeritier)}</span>.
                </li>
              ))}
            </ul>
          )}
        </section>
      );

    case "DAY_VOTE_RESULT":
      return (
        <section className="card text-center py-10 animate-fade-in space-y-4">
          <p className="text-4xl">{state.lastDeaths.length > 0 ? "⚰️" : "🕊️"}</p>
          <p className="font-display text-xl text-gold-300">
            {state.lastDeaths.length > 0
              ? "Le village a tranché."
              : "Personne n'a été banni(e) du village."}
          </p>
          {state.lastDeaths.length > 0 && (
            <ul className="space-y-2">
              {state.lastDeaths.map((d) => (
                <li key={d.playerId} className="text-sm text-night-100/90">
                  <strong className="text-blood-300">{d.nickname}</strong> était{" "}
                  <span className="text-gold-300">{revealedRoleLabel(d.roleId, d.wasHeritier)}</span>.
                </li>
              ))}
            </ul>
          )}
        </section>
      );

    case "TIE_DEFENSE": {
      const order = state.tieDefenseOrder ?? [];
      const currentId = state.tieDefenseCurrentSpeakerId;
      const currentIndex = currentId ? order.indexOf(currentId) : -1;
      const speaker = state.players.find((p) => p.id === currentId);
      const isMyTurn = Boolean(me?.isAlive) && me?.id === currentId;

      return (
        <section className="card text-center space-y-4">
          <h2 className="font-display text-lg text-blood-300">⚖️ Égalité ! Les accusés se défendent</h2>

          {speaker && (
            <div className="py-4 animate-fade-in" key={`${speaker.id}-${currentIndex}`}>
              <p className="text-xs text-night-100/60 uppercase tracking-wide mb-1">Se défend</p>
              <p className="font-display text-2xl text-gold-300">
                {speaker.isChef && "👑 "}
                {speaker.nickname}
              </p>
            </div>
          )}

          {isMyTurn && (
            <button
              className="btn-primary w-full"
              onClick={async () => {
                const { emitWithAck } = await import("@/lib/socket");
                await emitWithAck(SOCKET_EVENTS.TIE_DEFENSE_PASS_TURN, {});
              }}
            >
              Passer la parole
            </button>
          )}

          <p className="text-xs text-night-100/50">
            {isMyTurn
              ? "C'est votre tour — défendez-vous, puis passez la parole quand vous avez terminé."
              : "Chaque joueur à égalité se défend à tour de rôle avant le second vote."}
          </p>

          <ul className="space-y-1 text-left">
            {order.map((id, i) => {
              const p = state.players.find((pl) => pl.id === id);
              if (!p) return null;
              const status = i < currentIndex ? "done" : i === currentIndex ? "current" : "upcoming";
              return (
                <li
                  key={`${id}-${i}`}
                  className={`px-3 py-2 rounded-lg border flex items-center justify-between text-sm ${
                    status === "current"
                      ? "border-gold-400 bg-gold-400/10 text-gold-300"
                      : status === "done"
                        ? "border-night-800 text-night-100/30 line-through"
                        : "border-night-700 text-night-100/70"
                  }`}
                >
                  <span>
                    {p.isChef && "👑 "}
                    {p.nickname}
                  </span>
                  {status === "current" && <span className="text-xs">●</span>}
                </li>
              );
            })}
          </ul>
        </section>
      );
    }

    case "CHEF_SECOND_DEBATE": {
      const isChef = Boolean(me?.isAlive) && me?.id === state.chefId;

      if (state.secondDebateChoicePending) {
        if (isChef) {
          return <ChefSecondDebateChooser state={state} me={me!} />;
        }
        return (
          <section className="card text-center py-8 space-y-2 animate-fade-in">
            <p className="text-4xl">👑</p>
            <p className="font-display text-lg text-gold-300">
              Le Chef du village réfléchit à un second débat…
            </p>
            <p className="text-xs text-night-100/50">
              Il/elle peut accorder un temps de parole supplémentaire à quelques joueurs avant le vote.
            </p>
          </section>
        );
      }

      const order = state.secondDebateOrder ?? [];
      const currentId = state.secondDebateCurrentSpeakerId;
      const currentIndex = currentId ? order.indexOf(currentId) : -1;
      const speaker = state.players.find((p) => p.id === currentId);
      const isMyTurn = Boolean(me?.isAlive) && me?.id === currentId;

      if (order.length === 0) {
        return (
          <section className="card text-center py-8 animate-fade-in">
            <p className="text-sm text-night-100/60">Aucun second débat accordé — direction le vote…</p>
          </section>
        );
      }

      return (
        <section className="card text-center space-y-4">
          <h2 className="font-display text-lg text-gold-300">🎙️ Second débat</h2>
          {speaker && (
            <div className="py-4 animate-fade-in" key={`${speaker.id}-${currentIndex}`}>
              <p className="text-xs text-night-100/60 uppercase tracking-wide mb-1">
                Temps de parole supplémentaire accordé par le Chef à
              </p>
              <p className="font-display text-2xl text-gold-300">{speaker.nickname}</p>
            </div>
          )}
          {isMyTurn && (
            <button
              className="btn-primary w-full"
              onClick={async () => {
                const { emitWithAck } = await import("@/lib/socket");
                await emitWithAck(SOCKET_EVENTS.CHEF_SECOND_DEBATE_PASS_TURN, {});
              }}
            >
              Passer la parole
            </button>
          )}
          <ul className="space-y-1 text-left">
            {order.map((id, i) => {
              const p = state.players.find((pl) => pl.id === id);
              if (!p) return null;
              const status = i < currentIndex ? "done" : i === currentIndex ? "current" : "upcoming";
              return (
                <li
                  key={`${id}-${i}`}
                  className={`px-3 py-2 rounded-lg border flex items-center justify-between text-sm ${
                    status === "current"
                      ? "border-gold-400 bg-gold-400/10 text-gold-300"
                      : status === "done"
                        ? "border-night-800 text-night-100/30 line-through"
                        : "border-night-700 text-night-100/70"
                  }`}
                >
                  <span>{p.nickname}</span>
                  {status === "current" && <span className="text-xs">●</span>}
                </li>
              );
            })}
          </ul>
        </section>
      );
    }

    case "DAY_VOTE": {
      const votable =
        state.tiedPlayerIds.length > 0
          ? state.players.filter((p) => state.tiedPlayerIds.includes(p.id))
          : state.players;
      const order = state.dayVoteOrder ?? [];
      const currentId = state.dayVoteCurrentVoterId;
      const currentIndex = currentId ? order.indexOf(currentId) : -1;
      const currentVoter = state.players.find((p) => p.id === currentId);
      const isMyTurn = Boolean(me?.isAlive) && me?.id === currentId;

      return (
        <section
          className={`card space-y-3 ${isMyTurn ? "ring-2 ring-gold-400 animate-pulse-slow" : ""}`}
        >
          <h2 className="font-display text-lg text-gold-300">🗳️ Vote du village</h2>

          {currentVoter && (
            <div className="text-center py-2 animate-fade-in" key={`${currentVoter.id}-${currentIndex}`}>
              <p className="text-xs text-night-100/60 uppercase tracking-wide mb-1">C&apos;est au tour de</p>
              <p className="font-display text-xl text-gold-300">
                {currentVoter.isChef && "👑 "}
                {currentVoter.nickname}
              </p>
            </div>
          )}

          <p className="text-xs text-night-100/60 text-center">
            {isMyTurn
              ? "C'est votre tour — touchez un joueur, puis touchez à nouveau pour confirmer votre vote."
              : "Vote à main levée, un joueur à la fois. Tout le monde voit qui vote pour qui, en direct."}
          </p>
          {!me?.isAlive && <p className="text-xs text-night-100/60 text-center">Vous êtes spectateur(trice).</p>}

          <LiveVoteList
            candidates={votable}
            allPlayers={state.players}
            dayVotes={state.dayVotes}
            dayVoteTally={state.dayVoteTally}
            myId={me?.id ?? null}
            interactive={isMyTurn}
            // Deliberately no try/catch here — LiveVoteList already awaits
            // this itself and has its own error+retry handling (resets
            // `submitting`/`armedId` on rejection so the vote stays
            // clickable). An earlier fix here wrapped this in a try/catch
            // that swallowed the error before LiveVoteList's own catch ever
            // saw it — which meant on a real failure, LiveVoteList's
            // `submitting` flag never got reset and the vote stayed
            // PERMANENTLY locked with no way to retry short of a page
            // reload. Removed 17/08/2026 — let the rejection propagate.
            onSelect={async (targetId) => {
              const { emitWithAck } = await import("@/lib/socket");
              await emitWithAck(SOCKET_EVENTS.DAY_VOTE_CAST, { targetId });
            }}
            isConnected={isConnected}
          />

          {order.length > 0 && (
            <ul className="space-y-1 text-left">
              {order.map((id, i) => {
                const p = state.players.find((pl) => pl.id === id);
                if (!p) return null;
                const status = i < currentIndex ? "done" : i === currentIndex ? "current" : "upcoming";
                return (
                  <li
                    key={`${id}-${i}`}
                    className={`px-3 py-2 rounded-lg border flex items-center justify-between text-sm ${
                      status === "current"
                        ? "border-gold-400 bg-gold-400/10 text-gold-300"
                        : status === "done"
                          ? "border-night-800 text-night-100/30 line-through"
                          : "border-night-700 text-night-100/70"
                    }`}
                  >
                    <span>
                      {p.isChef && "👑 "}
                      {p.nickname}
                    </span>
                    {status === "current" && <span className="text-xs">●</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      );
    }

    case "ENDED":
      return (
        <section className="card text-center">
          <p className="font-display text-xl text-gold-300">Partie terminée</p>
        </section>
      );

    default:
      return null;
  }
}

/**
 * The Chef's picker for CHEF_SECOND_DEBATE: choose up to `secondDebateSlots`
 * players (or nobody) to receive one bonus speaking turn before the vote
 * opens. Multi-select, capped client-side to match the server's own limit
 * (see GameEngine.chooseSecondDebateSpeakers).
 */
function ChefSecondDebateChooser({
  state,
  me,
}: {
  state: GameStatePublic;
  me: GameStatePublic["players"][number];
}) {
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const eligible = state.players.filter((p) => p.isAlive && p.id !== me.id);
  const max = state.secondDebateSlots;

  function toggle(id: string) {
    setPicked((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= max) return prev;
      return [...prev, id];
    });
  }

  async function submit(playerIds: string[]) {
    setBusy(true);
    try {
      const { emitWithAck } = await import("@/lib/socket");
      await emitWithAck(SOCKET_EVENTS.CHEF_SECOND_DEBATE_CHOOSE, { playerIds });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card space-y-3">
      <h2 className="font-display text-lg text-gold-300">👑 Second débat (facultatif)</h2>
      <p className="text-sm text-night-100/70">
        Vous pouvez accorder un temps de parole supplémentaire à{" "}
        <strong className="text-gold-300">
          {max} joueur{max > 1 ? "s" : ""}
        </strong>{" "}
        au maximum avant le vote — ou à personne.
      </p>
      <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {eligible.map((p) => {
          const isPicked = picked.includes(p.id);
          const disabled = !isPicked && picked.length >= max;
          return (
            <li
              key={p.id}
              onClick={() => !disabled && toggle(p.id)}
              className={[
                "rounded-lg border px-3 py-2 text-sm transition",
                isPicked
                  ? "border-blood-400 bg-blood-500/20 cursor-pointer"
                  : disabled
                    ? "border-night-800 bg-night-900/40 opacity-40"
                    : "border-night-600 bg-night-800/70 cursor-pointer hover:border-gold-400/60",
              ].join(" ")}
            >
              {p.isChef && "👑 "}
              {p.nickname}
            </li>
          );
        })}
      </ul>
      {picked.length > 0 && (
        <p className="text-xs text-night-100/60">
          Sélectionné(s) :{" "}
          {picked
            .map((id) => state.players.find((p) => p.id === id)?.nickname ?? "?")
            .join(", ")}{" "}
          ({picked.length}/{max})
        </p>
      )}
      <div className="flex gap-2">
        <button className="btn-primary flex-1" disabled={busy} onClick={() => submit(picked)}>
          Confirmer{picked.length > 0 ? ` (${picked.length})` : ""}
        </button>
        <button className="btn-secondary" disabled={busy} onClick={() => submit([])}>
          Personne
        </button>
      </div>
    </section>
  );
}
