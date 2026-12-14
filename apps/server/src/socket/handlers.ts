import type { Server, Socket } from "socket.io";
import {
  SOCKET_EVENTS,
  DEFAULT_GAME_CONFIG,
  type AdminAuthPayload,
  type AfterlifeChatSendPayload,
  type AdminCreateGamePayload,
  type AdminKillPlayerPayload,
  type AdminSetSoundEffectsPayload,
  type AdminTogglePlayerMarkPayload,
  type SpectatorJoinPayload,
  type SpectatorJoinResult,
  type AdminUpdateConfigPayload,
  type BarbieRevealResultPayload,
  type BarbieRevealSubmitPayload,
  type ChasseurShootPayload,
  type ChefSecondDebateChoosePayload,
  type ChefSuccessionChoosePayload,
  type ChefVoteCastPayload,
  type ChefVolunteerPayload,
  type DayVoteCastPayload,
  type LoupVertGuessSubmitPayload,
  type LoupVertStolenPowerSubmitPayload,
  type MvpResultPayload,
  type MvpStatePayload,
  type MvpVoteCastPayload,
  type NightActionSubmitPayload,
  type PlayerJoinPayload,
  type PlayerReconnectPayload,
  type ReplayRequestPayload,
  type ReplayRequestResult,
  type NotesStatePayload,
  type ReplayStartedPayload,
  type WolfChatSendPayload,
  type LoversChatSendPayload,
  type WolfTargetPreviewPayload,
} from "@loupgarou/shared";
import { gameRegistry } from "../gameRegistry.js";
import { listPresets, savePreset, finalizeGameHistory } from "../db/persistence.js";
import { applyRatingUpdates } from "../rating/applyRating.js";
import { applyBaseProgression, applyMvpBonus } from "../progression/applyProgression.js";
import { applyBadgesForUser, applyBadgesForMvpWinners } from "../badges/applyBadges.js";
import { mvpVotingRegistry } from "../mvp/mvpVotingRegistry.js";
import { clearMvpVoteTimer, scheduleMvpVoteTimer } from "./mvpTimer.js";
import { readSessionFromCookieHeader } from "../auth/cookies.js";
import { broadcastGameState, notifyGame, notifyPlayer, pushNightStepState, pushRoleAssignments, roomForGame, roomForPlayer } from "./broadcast.js";
import { relayWolfChatMessage, pushWolfRoomState } from "./wolfRoom.js";
import { relayLoversChatMessage } from "./loversRoom.js";
import { setWolfTargetPreview, clearWolfTargetPreviewForVoter } from "./wolfTargetPreview.js";
import { getNote, saveNote, clearNotesForGame } from "../notes/notesRegistry.js";
import { relayAfterlifeChatMessage } from "./afterlife.js";
import { createReplayGame } from "./replay.js";
import { forceNextPhase } from "./forceNextPhase.js";
import { safeAck, type Ack, type SocketData } from "./types.js";
import { schedulePhaseTimer, clearPhaseTimer, setAfterTimerMutation } from "./timers.js";
import { pushAllPrompts } from "./sync.js";
import { logAction } from "../logging/actionLog.js";
import { wrapForIdempotency } from "./idempotency.js";

/**
 * Called after every state-mutating action, no matter which one. Centralizing
 * the GAME_ENDED emission here (via the one-shot consumeGameEndedNotification)
 * means it fires exactly once no matter WHAT caused the game to end — a
 * manual admin/Chef skip, a timer auto-advancing a phase, or a player's own
 * vote completing the day-vote queue — instead of needing every individual
 * call site that could possibly end the game to remember to check.
 *
 * Exported (only) so timerOrdering.test.ts can exercise the REAL production
 * sequence end-to-end — this function's own internal ordering (schedule
 * timer before broadcasting) was a real, previously-shipped bug; see the
 * comment on the schedulePhaseTimer/pushAllPrompts lines below.
 */
export function sync(io: Server, engine: import("@loupgarou/game-engine").GameEngine): void {
  // Cahier de charge #2 §17.1 — SEQUENTIAL night mode only (a no-op call
  // outside NIGHT/SEQUENTIAL, see GameEngine.isSequentialNightMode()):
  // every mutation funnels through this one sync(), so this is the single
  // place that needs to know about step advancement — no individual
  // handler (NIGHT_ACTION_SUBMIT, the Loup Vert side-channels, etc.) has to
  // remember to call it itself. May itself resolve the night and transition
  // to MORNING if this was the last outstanding step.
  if (engine.isSequentialNightMode()) engine.advanceNightStepIfComplete();
  // schedulePhaseTimer MUST run before pushAllPrompts, not after: it's the
  // only thing that ever calls engine.setPhaseTimer() to compute a FRESH
  // phaseEndsAt for whatever phase/speaker/step we're on right NOW. Every
  // broadcast pushAllPrompts sends (GAME_STATE.phaseEndsAt, NIGHT_PROMPT/
  // NIGHT_STEP_STATE's deadlineAt) reads engine.getPhaseEndsAt() at the
  // instant it's called — call it first and every client briefly receives
  // the PREVIOUS phase's already-expired deadline (rendering "0:00" or a
  // countdown that doesn't reset) until some unrelated later action
  // happens to trigger a fresh broadcast. This was a real, longstanding
  // bug affecting every transition (day discussion, day vote, night
  // actions, chef debate, etc.), not something specific to any one phase.
  schedulePhaseTimer(io, engine);
  pushAllPrompts(io, engine);
  if (engine.consumeGameEndedNotification()) {
    io.to(roomForGame(engine.getCode())).emit(SOCKET_EVENTS.GAME_ENDED, {
      stats: engine.getEndGameStats(),
    });

    // Feature 7 — personal notes are purged ONLY here, at GAME_ENDED, never
    // earlier (a disconnect, an idle-cleanup sweep, etc.) — see
    // notes/notesRegistry.ts's own doc comment for why.
    clearNotesForGame(engine.getCode());

    // Opens the post-game MVP vote (section 12) right away, independent of
    // everything below — every player who was in the game is eligible to
    // vote (and be voted for). It finalizes naturally once everyone's
    // voted (see MVP_VOTE_CAST below); an admin can also force it early
    // via ADMIN_FORCE_MVP_FINALIZE; and now it also carries its own
    // safety-net deadline (TimerConfig.mvpVote, default 2 minutes) so a
    // table that wanders off after the game doesn't leave the MVP screen —
    // and the XP/badge award that follows it — stuck open forever. See
    // mvp/mvpVotingRegistry.ts and socket/mvpTimer.ts.
    const playerIds = engine.getPlayers().map((p) => p.id);
    mvpVotingRegistry.open(engine.getCode(), playerIds, engine.getConfig().timers.mvpVote);
    const initialMvpState = buildMvpStatePayload(engine.getCode());
    if (initialMvpState) {
      io.to(roomForGame(engine.getCode())).emit(SOCKET_EVENTS.MVP_STATE, initialMvpState);
    }
    scheduleMvpVoteTimer(engine.getCode(), initialMvpState?.deadlineAt ?? null, () =>
      finalizeMvpVoting(io, engine),
    );

    // Turns this finished game into durable per-account history/stats (see
    // db/persistence.ts's finalizeGameHistory doc comment). Fire-and-forget:
    // best-effort like every other DB write here, must never block or
    // delay the GAME_ENDED experience for the people at the table.
    //
    // applyRatingUpdates and applyBaseProgression both run AFTER
    // finalizeGameHistory resolves, not in parallel with it — they update
    // columns on the exact PlayerRecord rows finalizeGameHistory just
    // upserted, so those rows have to exist first. They run in parallel
    // with EACH OTHER, though: neither touches a column the other writes.
    // Badge evaluation (cahier de charge #2 §17.4c) runs last, after BOTH:
    // it reads the PlayerRecord contribution columns finalizeGameHistory
    // just wrote AND the User.level applyBaseProgression may just have
    // bumped. gameRegistry's userId map is only cleared once everything is
    // done.
    const getUserId = (playerId: string) => gameRegistry.getPlayerUserId(playerId);
    void finalizeGameHistory(engine, getUserId)
      .then(() => Promise.all([applyRatingUpdates(engine, getUserId), applyBaseProgression(engine, getUserId)]))
      .then(() => {
        const userIds = [...new Set(playerIds.map(getUserId).filter((id): id is string => Boolean(id)))];
        return Promise.all(userIds.map((userId) => applyBadgesForUser(userId)));
      })
      .then(() => gameRegistry.clearPlayerUserIds(playerIds));
  }
}

// Timer-driven changes get the same follow-up as any action (see timers.ts).
setAfterTimerMutation(sync);

/** Null if MVP voting was never opened for this game (shouldn't happen once GAME_ENDED has fired, but never worth throwing over). */
function buildMvpStatePayload(gameCode: string): MvpStatePayload | null {
  const state = mvpVotingRegistry.getState(gameCode);
  if (!state) return null;
  return {
    votesCast: state.votes.size,
    totalEligible: state.eligiblePlayerIds.size,
    votedPlayerIds: [...state.votes.keys()],
    finalized: state.finalized,
    deadlineAt: state.deadlineAt,
  };
}

/**
 * Shared by the natural "everyone's voted" path, ADMIN_FORCE_MVP_FINALIZE,
 * and the deadline safety net (socket/mvpTimer.ts). Idempotent
 * (mvpVotingRegistry.finalize() is), so a stray double-call — e.g. the
 * last vote lands right as an admin also clicks force-finalize, or right
 * as the deadline fires — can't produce two different results or a
 * double XP/badge award. Always clears the pending deadline timer first,
 * however this got called, so a natural or admin-forced finalize never
 * leaves a stray timeout waiting to needlessly re-check an already-done
 * vote.
 */
function finalizeMvpVoting(io: Server, engine: import("@loupgarou/game-engine").GameEngine): void {
  const code = engine.getCode();
  clearMvpVoteTimer(code);
  const result = mvpVotingRegistry.finalize(code);
  const winners = result.winners.map((playerId) => {
    const player = engine.getPlayers().find((p) => p.id === playerId);
    return { playerId, nickname: player?.nickname ?? "?" };
  });
  const payload: MvpResultPayload = { winners };
  io.to(roomForGame(code)).emit(SOCKET_EVENTS.MVP_RESULT, payload);
  // Best-effort, same contract as every other post-game DB write — awards
  // the MVP bonus XP/mvpCount, re-evaluates badges for whoever just crossed
  // a mvpCount threshold (the "Populaire" badge — mvpCount is bumped here,
  // well after GAME_ENDED, not by applyBaseProgression), then frees this
  // game's in-memory vote state.
  void applyMvpBonus(code, result.winners)
    .then(() => applyBadgesForMvpWinners(code, result.winners))
    .then(() => mvpVotingRegistry.clear(code));
}

/** Shared by ADMIN_FORCE_NEXT_PHASE and CHEF_FORCE_NEXT_PHASE — same effect, different permission check. */
function runForceNextPhase(io: Server, engine: import("@loupgarou/game-engine").GameEngine): void {
  forceNextPhase(engine);
  sync(io, engine); // also handles the GAME_ENDED emission if this just finished the game
}

export function registerSocketHandlers(io: Server): void {
  io.on("connection", (socket: Socket<any, any, any, SocketData>) => {
    socket.data.isAdmin = false;
    logAction({ event: "connect", socketId: socket.id });

    // 18 août 2026 (FEATURES.md §23/§24) — logs EVERY incoming socket event
    // this connection sends, before its handler runs: what arrived, when,
    // and for whom. This is the persistent trail that was missing when
    // diagnosing "Confirmer does nothing" — the only evidence available at
    // the time was nginx's HTTP access log, which can't see individual
    // socket messages at all. gameCode/playerId are read fresh off
    // socket.data on every event (not captured once here) since they get
    // populated partway through this connection's life (ADMIN_AUTH/
    // PLAYER_JOIN/PLAYER_RECONNECT), not before it.
    socket.use((packet, next) => {
      const [event, payload] = packet;
      logAction({
        event,
        socketId: socket.id,
        gameCode: socket.data.gameCode,
        playerId: socket.data.playerId,
        isAdmin: socket.data.isAdmin,
        payload,
      });
      next();
    });

    // 18 août 2026 (FEATURES.md §25) — every socket.on(SOCKET_EVENTS...., ...)
    // registration below goes through this `on` wrapper instead of calling
    // socket.on directly, so every one of them gets automatic
    // retry-safety for free: if the client resends the same action
    // (same __rid) because its first ack got lost or timed out — see
    // apps/web/src/lib/socket.ts's emitWithAck — the handler's real logic
    // (and any side effect it has, like the Voyante's private "you saw X"
    // message or advancing the day-vote turn queue) runs at most once, and
    // the retry just replays the original response. Requests without a
    // __rid (there shouldn't be any left, but this is deliberately
    // permissive) behave exactly as before. See idempotency.ts for the
    // caching itself — kept as its own module so it has its own tests
    // independent of this 900-line file.
    const on = (event: string, handler: (payload: any, ack: Ack) => void): void => {
      socket.on(event, wrapForIdempotency(() => socket.data.playerId ?? socket.id, event, handler) as any);
    };

    // Game-independent clock sync: lets the client measure (and correct
    // for) drift between its own clock and this server's, so every
    // countdown it renders can be anchored to the SERVER's notion of "now"
    // instead of a possibly-skewed browser Date.now() — see
    // apps/web/src/lib/serverClock.ts for the client-side round-trip math
    // that consumes this. No game/auth context needed at all, so it's
    // registered here rather than further down with the game handlers.
    on(SOCKET_EVENTS.TIME_SYNC, (_payload: unknown, ack: Ack) => {
      safeAck(() => ({ serverNow: Date.now() }), ack);
    });

    // No shared password anymore. Omitting gameCode always succeeds and
    // creates a brand new game — anyone can do this, no gate at all.
    // Supplying gameCode means "let me resume as THIS game's host," which
    // only succeeds if hostToken matches the one issued when it was
    // created (see gameRegistry.create) — that's what actually protects
    // an in-progress game's admin view now that there's no typed secret.
    on(SOCKET_EVENTS.ADMIN_AUTH, (payload: AdminAuthPayload, ack: Ack) => {
      safeAck(() => {
        let engine: import("@loupgarou/game-engine").GameEngine;
        let hostToken: string;

        if (payload.gameCode) {
          engine = gameRegistry.requireGame(payload.gameCode);
          if (!gameRegistry.isValidHostToken(engine.getCode(), payload.hostToken)) {
            throw new Error("Jeton hôte invalide pour cette partie.");
          }
          hostToken = payload.hostToken!;
        } else {
          const created = gameRegistry.create(DEFAULT_GAME_CONFIG);
          engine = created.engine;
          hostToken = created.hostToken;
        }

        stopSpectating(io, socket);
        socket.data.isAdmin = true;
        socket.data.gameCode = engine.getCode();
        socket.join(roomForGame(engine.getCode()));
        gameRegistry.setAdminSocket(engine.getCode(), socket.id);
        sync(io, engine);
        return { code: engine.getCode(), hostToken };
      }, ack);
    });

    // For an already-authenticated host to spin up an additional game from
    // the same browser session (e.g. running two tables at once) without
    // losing their first game's admin connection.
    on(SOCKET_EVENTS.ADMIN_CREATE_GAME, (payload: AdminCreateGamePayload, ack: Ack) => {
      safeAck(() => {
        requireAdmin(socket);
        const { engine, hostToken } = gameRegistry.create(payload.config);
        socket.data.gameCode = engine.getCode();
        socket.join(roomForGame(engine.getCode()));
        gameRegistry.setAdminSocket(engine.getCode(), socket.id);
        sync(io, engine);
        return { code: engine.getCode(), hostToken };
      }, ack);
    });

    on(SOCKET_EVENTS.PLAYER_JOIN, (payload: PlayerJoinPayload, ack: Ack) => {
      safeAck(() => {
        // Every player must be logged into a permanent account (spec
        // section 1) — the account is the identity stats/history/rating
        // attach to; `payload.nickname` is only ever this game's disposable
        // pseudo (section 2). The account's own session cookie rides along
        // on the socket handshake automatically (see lib/socket.ts's
        // withCredentials on the client, cors credentials:true on the
        // server) — nothing about it is ever sent as part of the payload.
        const session = readSessionFromCookieHeader(socket.handshake.headers.cookie);
        if (!session) {
          throw new Error("Vous devez être connecté pour rejoindre une partie.");
        }
        const engine = gameRegistry.requireGame(payload.gameCode);
        stopSpectating(io, socket);

        // This account might already have a live seat in this game — closed
        // tab, new device, re-scanned the QR code, doesn't matter how they
        // got here. If so, resume that seat instead of erroring on a taken
        // nickname (or worse, silently creating a duplicate ghost player
        // under a different one). The client's own /play/<code> page fires
        // PLAYER_RECONNECT right after this, which is what actually
        // restores role/wolfTeammates — this only has to hand back the
        // right identity so that follow-up call finds the existing player.
        const existingPlayerId = gameRegistry.findPlayerIdForUser(engine, session.userId);
        if (existingPlayerId) {
          const existing = engine.getPlayers().find((p) => p.id === existingPlayerId)!;
          engine.setConnected(existing.id, true);
          // 18 août 2026 (§27) — see the matching pauseForDisconnect() call in
          // the "disconnect" handler below for the full rationale: a no-op
          // unless THIS reconnect is what the game was actually waiting on.
          engine.resumeFromDisconnect(existing.id);
          socket.data.gameCode = engine.getCode();
          socket.data.playerId = existing.id;
          gameRegistry.setCurrentSocket(existing.id, socket.id);
          socket.join(roomForGame(engine.getCode()));
          socket.join(roomForPlayer(existing.id));
          sync(io, engine);
          return { playerId: existing.id, reconnectToken: existing.reconnectToken };
        }

        const player = engine.addPlayer(payload.nickname);
        gameRegistry.setPlayerUserId(player.id, session.userId);
        gameRegistry.setCurrentSocket(player.id, socket.id);
        socket.data.gameCode = engine.getCode();
        socket.data.playerId = player.id;
        socket.join(roomForGame(engine.getCode()));
        socket.join(roomForPlayer(player.id));
        sync(io, engine);
        return { playerId: player.id, reconnectToken: player.reconnectToken };
      }, ack);
    });

    on(SOCKET_EVENTS.PLAYER_RECONNECT, (payload: PlayerReconnectPayload, ack: Ack) => {
      safeAck(() => {
        const engine = gameRegistry.requireGame(payload.gameCode);
        const player = engine.getPlayers().find((p) => p.id === payload.playerId);
        if (!player || player.reconnectToken !== payload.reconnectToken) {
          throw new Error("Reconnexion invalide.");
        }
        stopSpectating(io, socket);
        // Re-affirm the account link on every reconnect (new tab, page
        // refresh, or a server restart that wiped gameRegistry's in-memory
        // map) — same session-cookie source as PLAYER_JOIN. Best-effort: an
        // expired/missing cookie here just means this reconnect won't be
        // attributable to an account in the eventual history write; it
        // must never block someone from getting back into a game they were
        // already in.
        const session = readSessionFromCookieHeader(socket.handshake.headers.cookie);
        if (session) gameRegistry.setPlayerUserId(player.id, session.userId);
        engine.setConnected(player.id, true);
        // 18 août 2026 (§27) — see pauseForDisconnect()'s call site below.
        engine.resumeFromDisconnect(player.id);
        socket.data.gameCode = engine.getCode();
        socket.data.playerId = player.id;
        gameRegistry.setCurrentSocket(player.id, socket.id);
        socket.join(roomForGame(engine.getCode()));
        socket.join(roomForPlayer(player.id));
        const wolfTeammates = engine.getWolfTeammates(player.id);
        io.to(roomForPlayer(player.id)).emit(SOCKET_EVENTS.ROLE_ASSIGNED, {
          playerId: player.id,
          roleId: player.roleId,
          wolfTeammates,
        });
        sync(io, engine);
        return { roleId: player.roleId, wolfTeammates };
      }, ack);
    });

    // 14 déc. 2026 — spectator mode. A logged-in account that is NOT a
    // player in this game watches it live: the socket joins the game's
    // public room only (GAME_STATE, NIGHT_STEP_STATE, notifications, end
    // screen) — never roomForPlayer, so no role, prompt, wolf room or
    // Afterlife ever reaches it. socket.data.gameCode/playerId are left
    // unset on purpose: every player/admin action handler resolves its game
    // through those (requireGameFor), so a spectator socket can't act.
    on(SOCKET_EVENTS.SPECTATOR_JOIN, (payload: SpectatorJoinPayload, ack: Ack) => {
      safeAck((): SpectatorJoinResult => {
        const session = readSessionFromCookieHeader(socket.handshake.headers.cookie);
        if (!session) {
          throw new Error("Vous devez être connecté pour regarder une partie.");
        }
        const engine = gameRegistry.requireGame(payload.gameCode);
        const code = engine.getCode();
        if (gameRegistry.findPlayerIdForUser(engine, session.userId)) {
          return { alreadyPlayer: true };
        }
        if (engine.getPhase() === "LOBBY") {
          throw new Error("La partie n'a pas encore commencé — rejoignez-la comme joueur.");
        }
        if (engine.getPhase() === "ENDED") {
          throw new Error("Cette partie est terminée.");
        }
        // This tab was watching another game before: leave it properly.
        if (socket.data.spectatorGameCode && socket.data.spectatorGameCode !== code) stopSpectating(io, socket);
        gameRegistry.addSpectator(code, socket.id, session.userId, session.username);
        socket.data.spectatorGameCode = code;
        socket.join(roomForGame(code));
        broadcastGameState(io, engine);
        pushNightStepState(io, engine); // a spectator joining mid-night (SEQUENTIAL) sees whose step it is right away
        return { spectating: true };
      }, ack);
    });

    on(SOCKET_EVENTS.SPECTATOR_LEAVE, (_payload: unknown, ack: Ack) => {
      safeAck(() => stopSpectating(io, socket), ack);
    });

    // Instant replay. Sent from the requester's own PLAYER socket (the end
    // screen lives on /play/<code>, not /admin/<code> — those are normally
    // two separate tabs/sockets) — hostToken in the payload is what proves
    // they're allowed to do this, same validation ADMIN_AUTH resumption
    // uses, since this socket was never registered as this game's admin
    // socket. See socket/replay.ts for the actual roster-carrying logic.
    on(SOCKET_EVENTS.REPLAY_REQUEST, (payload: ReplayRequestPayload, ack: Ack) => {
      safeAck(() => {
        const oldEngine = gameRegistry.requireGame(payload.gameCode);
        if (!gameRegistry.isValidHostToken(payload.gameCode, payload.hostToken)) {
          throw new Error("Seul l'hôte de la partie précédente peut la relancer.");
        }
        if (oldEngine.getPhase() !== "ENDED") {
          throw new Error("La partie précédente n'est pas encore terminée.");
        }

        const { engine: newEngine, hostToken: newHostToken, roster } = createReplayGame(oldEngine);
        sync(io, newEngine);

        // Everyone ELSE gets pushed their new identity so their own
        // /play/<oldCode> tab (still sitting on the end screen) can follow
        // automatically — the requester gets theirs directly below instead,
        // no need to also broadcast it back to their own room.
        const requesterEntry = roster.find((r) => r.oldPlayerId === socket.data.playerId);
        for (const entry of roster) {
          if (entry === requesterEntry) continue;
          const startedPayload: ReplayStartedPayload = {
            gameCode: newEngine.getCode(),
            playerId: entry.newPlayerId,
            reconnectToken: entry.reconnectToken,
          };
          io.to(roomForPlayer(entry.oldPlayerId)).emit(SOCKET_EVENTS.REPLAY_STARTED, startedPayload);
        }

        const result: ReplayRequestResult = { code: newEngine.getCode(), hostToken: newHostToken };
        if (requesterEntry) {
          result.playerId = requesterEntry.newPlayerId;
          result.reconnectToken = requesterEntry.reconnectToken;
        }
        return result;
      }, ack);
    });

    socket.on("disconnect", (reason) => {
      // 14 déc. 2026 — a spectator tab closing: drop it from the list
      // everyone sees. Independent of the player logic below (a spectator
      // socket never has gameCode/playerId set).
      stopSpectating(io, socket);
      const { gameCode, playerId } = socket.data;
      // Socket.IO's own disconnect reason ("transport close", "ping
      // timeout", "client namespace disconnect", "transport error", ...) —
      // logged unconditionally (even for a socket that never joined a game)
      // since this is exactly the "was it really a network drop, and why"
      // question that used to require guessing from indirect evidence (see
      // FEATURES.md §23).
      logAction({ event: "disconnect", socketId: socket.id, gameCode, playerId, reason });
      if (!gameCode) return;
      const engine = gameRegistry.get(gameCode);
      if (!engine) return;
      // Guards against a race: if this account already reconnected from a
      // NEW tab/device before this (old, stale) socket's disconnect event
      // arrived, that new socket is now the current one for this player —
      // this stale disconnect must not flip them back to disconnected and
      // stomp on the reconnect that already happened. See gameRegistry's
      // isCurrentSocket doc comment.
      if (playerId && gameRegistry.isCurrentSocket(playerId, socket.id)) {
        engine.setConnected(playerId, false);
        // 18 août 2026 (§27) — real live-game incident (FEATURES.md §27): a
        // hard per-turn timeout (30s sequential-night step, 25s day-vote
        // turn, etc.) doesn't care WHY a player hasn't acted yet — it fires
        // just the same whether they're thinking or their wifi dropped. A
        // Salvateur whose connection blipped during their own night step had
        // their protection silently skipped with zero record; a day-voter
        // caught by a mass network drop got skipped the same way mid-vote.
        // Neither is a "the game rejected an action" bug — the action never
        // reached the server at all. Freezing the clock the instant the
        // player the game is CURRENTLY waiting on drops (see
        // GameEngine.pauseForDisconnect's doc comment for why this is scoped
        // to only that player, not every disconnect) means a short blip
        // costs nothing, and a long outage simply pauses instead of forcing
        // a bad auto-resolution — the admin can still always force-resume
        // manually if someone is truly gone for good.
        engine.pauseForDisconnect(playerId);
        sync(io, engine);
      }
    });

    // -----------------------------------------------------------------
    // Admin game-lifecycle actions
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.ADMIN_UPDATE_CONFIG, (payload: AdminUpdateConfigPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.updateConfig(payload.config);
        sync(io, engine);
      }, ack);
    });

    // Deliberately separate from ADMIN_UPDATE_CONFIG: sound is cosmetic and
    // togglable anytime, including mid-game, unlike role counts/timers/etc.
    on(SOCKET_EVENTS.ADMIN_SET_SOUND_EFFECTS, (payload: AdminSetSoundEffectsPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.setSoundEffectsEnabled(payload.enabled);
        sync(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_START_GAME, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        const result = engine.startGame();
        pushRoleAssignments(io, engine);
        sync(io, engine);
        return result;
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_PAUSE, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.pause();
        clearPhaseTimer(engine.getCode());
        broadcastGameState(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_RESUME, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.resume();
        sync(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_FORCE_NEXT_PHASE, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        runForceNextPhase(io, engine);
      }, ack);
    });

    // Same underlying mechanism as ADMIN_FORCE_NEXT_PHASE, but self-serve
    // for whoever is currently the elected (and still alive) Chef du
    // village — checked live against chefId at click time, so the power
    // correctly transfers to a successor after a Chef-succession and is
    // revoked the instant the Chef dies, with no separate bookkeeping.
    on(SOCKET_EVENTS.CHEF_FORCE_NEXT_PHASE, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireChefGame(socket);
        runForceNextPhase(io, engine);
        // Skip the toast if this skip just ended the game outright — the
        // victory screen is the more prominent (and sufficient) signal.
        if (engine.getPhase() !== "ENDED") {
          notifyGame(io, engine.getCode(), "INFO", "👑 Le Chef du village a fait avancer la partie.");
        }
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_UNDO_PHASE, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        const undone = engine.undoPhase();
        if (!undone) throw new Error("Rien à annuler.");
        sync(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_END_GAME, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.endGame();
        sync(io, engine); // also handles the GAME_ENDED emission
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_REVEAL_ROLES, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.revealRolesEarly();
        broadcastGameState(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_FORCE_START_CHEF_ELECTION, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.forceStartChefDebate();
        sync(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_KILL_PLAYER, (payload: AdminKillPlayerPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.adminKillPlayer(payload.playerId);
        sync(io, engine); // also handles GAME_ENDED if this was the winning blow
      }, ack);
    });

    // 14 déc. 2026 — hidden player mark (see afterlifeDecoys.ts). Any phase:
    // the admin may mark someone after the game has already started.
    on(SOCKET_EVENTS.ADMIN_TOGGLE_PLAYER_MARK, (payload: AdminTogglePlayerMarkPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        if (!engine.getPlayers().some((p) => p.id === payload.playerId)) {
          throw new Error("Joueur introuvable.");
        }
        gameRegistry.toggleMark(engine.getCode(), payload.playerId);
        sync(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_SAVE_PRESET, (payload: { name: string; config: unknown }, ack: Ack) => {
      safeAck(async () => {
        requireAdmin(socket);
        await savePreset(payload.name, payload.config as object);
      }, ack);
    });

    on(SOCKET_EVENTS.ADMIN_LIST_PRESETS, (_payload: unknown, ack: Ack) => {
      safeAck(async () => {
        requireAdmin(socket);
        return listPresets();
      }, ack);
    });

    // -----------------------------------------------------------------
    // Chef du village election
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.CHEF_VOLUNTEER, (payload: ChefVolunteerPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        engine.volunteerForChef(payload.playerId ?? socket.data.playerId!);
        sync(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.CHEF_DEBATE_NEXT_SPEAKER, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        engine.advanceChefSpeaker();
        sync(io, engine);
      }, ack);
    });

    // Self-serve "passe la parole" for the chef debate — same pattern as
    // DAY_DISCUSSION_PASS_TURN / TIE_DEFENSE_PASS_TURN below.
    on(SOCKET_EVENTS.CHEF_DEBATE_PASS_TURN, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const currentSpeakerId = engine.getCurrentChefDebateSpeakerId();
        if (!socket.data.isAdmin && socket.data.playerId !== currentSpeakerId) {
          throw new Error("Ce n'est pas votre tour de parler.");
        }
        engine.advanceChefSpeaker();
        sync(io, engine);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Day discussion — self-serve "passe la parole"
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.DAY_DISCUSSION_PASS_TURN, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const currentSpeakerId = engine.getCurrentDaySpeakerId();
        if (!socket.data.isAdmin && socket.data.playerId !== currentSpeakerId) {
          throw new Error("Ce n'est pas votre tour de parler.");
        }
        engine.advanceDaySpeaker();
        sync(io, engine);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Barbie — one-shot mid-day-discussion reveal
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.BARBIE_REVEAL_SUBMIT, (payload: BarbieRevealSubmitPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const barbieId = payload.playerId ?? socket.data.playerId!;
        const barbieNickname = engine.getPlayers().find((p) => p.id === barbieId)?.nickname ?? "?";
        const outcome = engine.useBarbiePower(barbieId, payload.targetId);

        // Deliberately public and broadcast to the WHOLE room (not
        // notifyPlayer): this is the one reveal in the game that's meant to
        // be seen by everyone, in sync, so every client can play the same
        // card-flip animation at the same moment before discussion resumes.
        const resultPayload: BarbieRevealResultPayload = {
          barbieId,
          barbieNickname,
          targetId: outcome.targetId,
          targetNickname: outcome.targetNickname,
          targetRoleId: outcome.targetRoleId,
          outcome: outcome.outcome,
          newChefId: outcome.newChefId,
        };
        io.to(roomForGame(engine.getCode())).emit(SOCKET_EVENTS.BARBIE_REVEAL_RESULT, resultPayload);

        sync(io, engine);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Alien — force an early nightfall from the middle of a day discussion
    // -----------------------------------------------------------------
    //
    // Deliberately silent: no BARBIE-style broadcast, no notifyGame/
    // notifyPlayer of any kind. Everyone just sees the day discussion end
    // and a normal night begin, exactly like any other end-of-day
    // transition (endDay1Discussion/endDayDiscussion) — see
    // GameEngine.triggerAlienNightfall's doc comment for why this must
    // never be attributed to anyone, on-screen or in any log a player can
    // see.
    on(SOCKET_EVENTS.ALIEN_FORCE_NIGHTFALL, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const alienId = socket.data.playerId!;
        engine.triggerAlienNightfall(alienId);
        sync(io, engine);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Chef's second debate (CHEF_SECOND_DEBATE) — optional bonus turns
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.CHEF_SECOND_DEBATE_CHOOSE, (payload: ChefSecondDebateChoosePayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const state = engine.getPublicState();
        if (!socket.data.isAdmin && socket.data.playerId !== state.chefId) {
          throw new Error("Seul le Chef du village peut accorder un second débat.");
        }
        engine.chooseSecondDebateSpeakers(payload.playerIds);
        sync(io, engine);
      }, ack);
    });

    // Self-serve "passe la parole" for a bonus speaker's own turn, same pattern as DAY_DISCUSSION_PASS_TURN.
    on(SOCKET_EVENTS.CHEF_SECOND_DEBATE_PASS_TURN, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const currentSpeakerId = engine.getCurrentSecondDebateSpeakerId();
        if (!socket.data.isAdmin && socket.data.playerId !== currentSpeakerId) {
          throw new Error("Ce n'est pas votre tour de parler.");
        }
        engine.advanceSecondDebateSpeaker();
        sync(io, engine);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Tie defense — self-serve "passe la parole" (same pattern as day discussion)
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.TIE_DEFENSE_PASS_TURN, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const currentSpeakerId = engine.getCurrentTieDefenseSpeakerId();
        if (!socket.data.isAdmin && socket.data.playerId !== currentSpeakerId) {
          throw new Error("Ce n'est pas votre tour de parler.");
        }
        engine.advanceTieDefenseSpeaker();
        sync(io, engine);
      }, ack);
    });

    on(SOCKET_EVENTS.CHEF_VOTE_CAST, (payload: ChefVoteCastPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        engine.castChefVote(payload.voterId ?? socket.data.playerId!, payload.candidateId);
        // Don't make the table sit out the rest of CHEF_VOTE's timer once
        // nobody's left to vote — tally and reveal the Chef immediately,
        // same "no fixed deadline once everyone's spoken" fix as the
        // post-game MVP vote. sync() (not just broadcastGameState) so the
        // now-CHEF_REVEAL phase gets its own fresh timer scheduled right
        // away instead of briefly carrying CHEF_VOTE's stale deadline.
        if (engine.isChefVoteComplete()) {
          engine.tallyChefVoteAndProceed();
          sync(io, engine);
        } else {
          broadcastGameState(io, engine);
        }
      }, ack);
    });

    // The admin (or an autoprogress timer) is the one that actually tallies.
    on(SOCKET_EVENTS.CHEF_ELECTED, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        const electedId = engine.tallyChefVoteAndProceed();
        sync(io, engine);
        return { electedId };
      }, ack);
    });

    // -----------------------------------------------------------------
    // Day discussion / vote
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.DAY_VOTE_CAST, (payload: DayVoteCastPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        // castDayVote() itself enforces turn order (throws if it isn't this
        // voter's turn) and advances the per-voter queue, which may end the
        // round (tally) or the whole game — sync() (not broadcastGameState)
        // is required here so the next voter's fresh timer gets scheduled
        // and any resulting GAME_ENDED gets emitted.
        engine.castDayVote(payload.voterId ?? socket.data.playerId!, payload.targetId);
        sync(io, engine);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Night actions
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.NIGHT_ACTION_SUBMIT, (payload: NightActionSubmitPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const playerId = payload.playerId ?? socket.data.playerId!;
        engine.submitNightAction(
          playerId,
          payload.actionType,
          payload.targetId,
          payload.guessedRoleId,
          payload.secondTargetId,
        );
        // The vote just landed in getWolfKillVotes() (CONFIRMED) — drop the
        // now-redundant pre-confirm preview entry so teammates see this
        // voter transition cleanly from "considering…" to locked-in,
        // instead of briefly showing both.
        if (payload.actionType === "KILL_VOTE") {
          clearWolfTargetPreviewForVoter(engine.getCode(), playerId);
        }

        // The Voyante's power is otherwise silent: her INSPECT action has
        // no other feedback channel, so tell her privately what she saw.
        if (payload.actionType === "INSPECT") {
          const result = engine.getLastVoyanteResult(playerId);
          if (result) {
            const verdict = result.result === "LOUP" ? "un Loup-Garou" : "un(e) villageois(e) (pas de loup)";
            notifyPlayer(io, playerId, "INFO", `🔮 ${result.targetNickname} est ${verdict}.`);
          }
        }

        // The Alien's guess is otherwise completely silent to everyone,
        // including — deliberately — the rest of the village: a correct
        // guess just looks like an ordinary death at dawn, with no hint an
        // Alien was involved. He alone gets to know whether he was right,
        // exactly like the Voyante above, via his own private channel.
        if (payload.actionType === "ALIEN_GUESS") {
          const result = engine.getAlienLastGuessResult(playerId);
          if (result === "CORRECT") {
            notifyPlayer(io, playerId, "INFO", "👽 Votre supposition était juste.");
          } else if (result === "WRONG") {
            notifyPlayer(io, playerId, "INFO", "👽 Votre supposition était fausse.");
          }
        }

        // Must re-push night prompts (not just broadcast state): once the
        // wolves lock in a target, roles prompted later in priority order
        // (e.g. Sorcière) need their context refreshed with that target —
        // otherwise they're stuck looking at the stale prompt from the
        // start of the night, before any wolf had voted. This is safe to
        // do unconditionally because pushNightPrompts (via
        // engine.getNightPrompts()) only re-sends to players who HAVEN'T
        // submitted an action yet — someone who already acted (e.g. the
        // wolves themselves) will never have their prompt reopened by a
        // later role's submission.
        sync(io, engine);
      }, ack);
    });

    // Loup Vert's two extra, independent night actions — see
    // packages/shared/src/events.ts's LOUP_VERT_* comments for why these
    // live on their own channel instead of NIGHT_ACTION_SUBMIT.
    on(SOCKET_EVENTS.LOUP_VERT_GUESS_SUBMIT, (payload: LoupVertGuessSubmitPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const loupVertId = payload.playerId ?? socket.data.playerId!;
        const outcome = engine.submitLoupVertGuess(loupVertId, payload.targetId, payload.guessedRoleId);

        // Secrecy requirement: NEVER announce this to the room. Only the
        // Loup Vert himself learns whether he was right (so he can play
        // on), and only the victim — on a correct guess — learns their
        // power was stolen. Everyone else sees nothing at all right now;
        // the victim's later actions (or lack thereof) just look normal.
        if (outcome.correct) {
          notifyPlayer(
            io,
            loupVertId,
            "INFO",
            outcome.permanent
              ? "🐺 Vous avez deviné juste ! Vous héritez du pouvoir de vengeance du Chasseur, pour toujours."
              : "🐺 Vous avez deviné juste ! Vous empruntez son pouvoir pour cette nuit.",
          );
          notifyPlayer(
            io,
            payload.targetId,
            "INFO",
            "🐺 Le Loup vert a deviné votre rôle et vous a volé votre pouvoir. Vous êtes désormais un(e) simple villageois(e).",
          );
          // The victim's roleId flipped to VILLAGEOIS this instant (see
          // LoupVert.submitGuess) — re-send everyone's private ROLE_ASSIGNED
          // so the victim's own client updates immediately and drops its
          // now-stale night prompt (e.g. a Sorcière mid-way through deciding
          // whether to heal/poison loses that UI right away), instead of
          // silently keeping stale role/prompt state until the next
          // reconnect. Harmless no-op for every other player: their roleId
          // hasn't changed, and this is sent privately per-player, never to
          // the room, so it can't leak who was targeted.
          pushRoleAssignments(io, engine);
        } else {
          notifyPlayer(io, loupVertId, "INFO", "🐺 Mauvaise pioche — ce n'était pas son rôle.");
        }

        sync(io, engine); // may open the LOUP_VERT_STOLEN_POWER_PROMPT this same night
      }, ack);
    });

    socket.on(
      SOCKET_EVENTS.LOUP_VERT_STOLEN_POWER_SUBMIT,
      (payload: LoupVertStolenPowerSubmitPayload, ack: Ack) => {
        safeAck(() => {
          const engine = requireGameFor(socket);
          const loupVertId = payload.playerId ?? socket.data.playerId!;
          engine.submitLoupVertStolenPowerAction(loupVertId, payload.actionType, payload.targetId);
          sync(io, engine);
        }, ack);
      },
    );

    on(SOCKET_EVENTS.CHASSEUR_SHOOT, (payload: ChasseurShootPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const shooterId = payload.playerId ?? socket.data.playerId!;
        engine.submitChasseurShot(shooterId, payload.targetId);
        sync(io, engine);
        if (engine.getPhase() === "ENDED") {
          io.to(roomForGame(engine.getCode())).emit(SOCKET_EVENTS.GAME_ENDED, {
            stats: engine.getEndGameStats(),
          });
        }
      }, ack);
    });

    on(SOCKET_EVENTS.CHEF_SUCCESSION_CHOOSE, (payload: ChefSuccessionChoosePayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const deadChefId = socket.data.playerId!;
        engine.chooseChefSuccessor(deadChefId, payload.successorId);
        sync(io, engine);
        if (engine.getPhase() === "ENDED") {
          io.to(roomForGame(engine.getCode())).emit(SOCKET_EVENTS.GAME_ENDED, {
            stats: engine.getEndGameStats(),
          });
        }
      }, ack);
    });

    // -----------------------------------------------------------------
    // Wolf private chat
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.WOLF_CHAT_SEND, (payload: WolfChatSendPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const playerId = payload.playerId ?? socket.data.playerId!;
        relayWolfChatMessage(io, engine, playerId, payload.message);
      }, ack);
    });

    // 14 déc. 2026 — Cupidon's couple chat (night only, see loversRoom.ts).
    on(SOCKET_EVENTS.LOVERS_CHAT_SEND, (payload: LoversChatSendPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        relayLoversChatMessage(io, engine, socket.data.playerId!, String(payload?.message ?? ""));
      }, ack);
    });

    // Feature 6 — live "who's currently considering whom" during the
    // wolves' KILL_VOTE prompt, fired on every LOCAL selection change
    // (before "Confirmer"), not just the final submit. See
    // WolfTargetPreviewPayload's doc comment. Silently ignored outside
    // NIGHT (a stray click after the night already resolved) rather than
    // throwing — this is a pure UI courtesy, never worth an error toast.
    on(SOCKET_EVENTS.WOLF_TARGET_PREVIEW, (payload: WolfTargetPreviewPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const playerId = socket.data.playerId!;
        if (!engine.getWolfRoomMemberIds().includes(playerId)) {
          throw new Error("Vous n'avez pas accès à cette action.");
        }
        if (engine.getPhase() !== "NIGHT") return;
        if (payload.targetId !== null && !engine.getPlayers().some((p) => p.id === payload.targetId && p.isAlive)) {
          throw new Error("Cible invalide.");
        }
        setWolfTargetPreview(engine.getCode(), playerId, payload.targetId);
        pushWolfRoomState(io, engine);
      }, ack);
    });

    // Cahier de charge #2 §17.3 — the Afterlife: same pattern as the wolf
    // chat above, but relayAfterlifeChatMessage itself is the ONE place
    // that checks membership (currently dead — see
    // GameEngine.getAfterlifeMemberIds), so a living player who somehow
    // fires this event gets rejected there rather than needing a second
    // check duplicated here.
    on(SOCKET_EVENTS.AFTERLIFE_CHAT_SEND, (payload: AfterlifeChatSendPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const playerId = payload.playerId ?? socket.data.playerId!;
        relayAfterlifeChatMessage(io, engine, playerId, payload.message);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Post-game MVP vote (section 12) — opened automatically in sync()
    // above, the moment GAME_ENDED fires.
    // -----------------------------------------------------------------

    on(SOCKET_EVENTS.MVP_VOTE_CAST, (payload: MvpVoteCastPayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const voterId = socket.data.playerId;
        if (!voterId) throw new Error("Seul un joueur ayant participé à la partie peut voter.");
        mvpVotingRegistry.castVote(engine.getCode(), voterId, payload.votedForId);

        const state = buildMvpStatePayload(engine.getCode());
        if (state) io.to(roomForGame(engine.getCode())).emit(SOCKET_EVENTS.MVP_STATE, state);

        if (mvpVotingRegistry.isComplete(engine.getCode())) {
          finalizeMvpVoting(io, engine);
        }
      }, ack);
    });

    // Safety valve for a straggler who never comes back to vote — same
    // idea as ADMIN_FORCE_NEXT_PHASE, since this vote otherwise has no
    // fixed deadline by design.
    on(SOCKET_EVENTS.ADMIN_FORCE_MVP_FINALIZE, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireAdminGame(socket);
        finalizeMvpVoting(io, engine);
      }, ack);
    });

    // -----------------------------------------------------------------
    // Personal notes (Feature 7)
    // -----------------------------------------------------------------

    // Fetched once when a player's notes panel first opens (or right after
    // a reconnect) — never pushed proactively, since nothing but the
    // player's own future NOTES_SAVE ever changes it.
    on(SOCKET_EVENTS.NOTES_GET, (_payload: unknown, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const playerId = socket.data.playerId;
        if (!playerId) throw new Error("Vous devez être un joueur de cette partie.");
        const response: NotesStatePayload = { text: getNote(engine.getCode(), playerId) };
        return response;
      }, ack);
    });

    on(SOCKET_EVENTS.NOTES_SAVE, (payload: NotesStatePayload, ack: Ack) => {
      safeAck(() => {
        const engine = requireGameFor(socket);
        const playerId = socket.data.playerId;
        if (!playerId) throw new Error("Vous devez être un joueur de cette partie.");
        saveNote(engine.getCode(), playerId, payload.text);
      }, ack);
    });
  });
}

/**
 * 14 déc. 2026 — takes this socket out of whatever game it was watching as
 * a spectator (if any) and refreshes that game's spectator list. Called on
 * SPECTATOR_LEAVE and whenever the same socket becomes a player or an admin,
 * so one browser tab is never in two games' rooms at once.
 */
function stopSpectating(io: Server, socket: Socket<any, any, any, SocketData>): void {
  const code = socket.data.spectatorGameCode;
  if (!code) return;
  socket.data.spectatorGameCode = undefined;
  socket.leave(roomForGame(code));
  if (gameRegistry.removeSpectator(code, socket.id)) {
    const engine = gameRegistry.get(code);
    if (engine) broadcastGameState(io, engine);
  }
}

function requireGameFor(socket: Socket<any, any, any, SocketData>) {
  const code = socket.data.gameCode;
  if (!code) throw new Error("Aucune partie associée à cette connexion.");
  return gameRegistry.requireGame(code);
}

function requireAdminGame(socket: Socket<any, any, any, SocketData>) {
  if (!socket.data.isAdmin) throw new Error("Action réservée à l'administrateur.");
  return requireGameFor(socket);
}

function requireAdmin(socket: Socket<any, any, any, SocketData>) {
  if (!socket.data.isAdmin) throw new Error("Action réservée à l'administrateur.");
}

/** Gate for CHEF_FORCE_NEXT_PHASE: must be the currently elected AND still-alive Chef. */
function requireChefGame(socket: Socket<any, any, any, SocketData>) {
  const engine = requireGameFor(socket);
  const state = engine.getPublicState();
  const me = state.players.find((p) => p.id === socket.data.playerId);
  if (!state.chefId || socket.data.playerId !== state.chefId || !me?.isAlive) {
    throw new Error("Action réservée au Chef du village actuellement en vie.");
  }
  return engine;
}

