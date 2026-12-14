import type { Server } from "socket.io";
import {
  SOCKET_EVENTS,
  type LoversChatMessagePayload,
  type LoversRoomStatePayload,
} from "@loupgarou/shared";
import type { GameEngine } from "@loupgarou/game-engine";
import { roomForPlayer } from "./broadcast.js";

/**
 * 14 déc. 2026 — Cupidon's couple chat. Same shape as the wolf room
 * (wolfRoom.ts): membership always comes fresh from the engine
 * (getLoversRoomMemberIds — both lovers, only while both are alive), and
 * it is only open during the NIGHT phase (pushAllPrompts only calls
 * pushLoversRoomState at night, and relayLoversChatMessage refuses outside
 * it). Unlike the wolf chat, the history is kept here per game, so a lover
 * who reloads the page can still reread earlier nights.
 *
 * Keyed by engine object: when a game is removed from gameRegistry the
 * engine is dropped and its history goes with it — no cleanup needed.
 */
const historyByEngine = new WeakMap<GameEngine, LoversChatMessagePayload[]>();

const MAX_MESSAGES = 300;

function historyFor(engine: GameEngine): LoversChatMessagePayload[] {
  let history = historyByEngine.get(engine);
  if (!history) {
    history = [];
    historyByEngine.set(engine, history);
  }
  return history;
}

export function pushLoversRoomState(io: Server, engine: GameEngine): void {
  if (engine.getPhase() !== "NIGHT") return;
  const memberIds = engine.getLoversRoomMemberIds();
  if (memberIds.length === 0) return;
  const players = engine.getPlayers();
  const payload: LoversRoomStatePayload = {
    members: memberIds.map((id) => {
      const p = players.find((pl) => pl.id === id)!;
      return { id: p.id, nickname: p.nickname };
    }),
    messages: [...historyFor(engine)],
  };
  for (const id of memberIds) {
    io.to(roomForPlayer(id)).emit(SOCKET_EVENTS.LOVERS_ROOM_STATE, payload);
  }
}

export function relayLoversChatMessage(io: Server, engine: GameEngine, senderId: string, message: string): void {
  const memberIds = engine.getLoversRoomMemberIds();
  if (!memberIds.includes(senderId)) {
    throw new Error("Vous n'avez pas accès au chat des amoureux.");
  }
  if (engine.getPhase() !== "NIGHT") {
    throw new Error("Le chat des amoureux n'est ouvert que la nuit.");
  }
  const text = message.trim().slice(0, 500);
  if (!text) throw new Error("Message vide.");
  const sender = engine.getPlayers().find((p) => p.id === senderId)!;
  const payload: LoversChatMessagePayload = {
    playerId: sender.id,
    nickname: sender.nickname,
    message: text,
    timestamp: Date.now(),
  };
  const history = historyFor(engine);
  history.push(payload);
  if (history.length > MAX_MESSAGES) history.splice(0, history.length - MAX_MESSAGES);
  for (const id of memberIds) {
    io.to(roomForPlayer(id)).emit(SOCKET_EVENTS.LOVERS_CHAT_MESSAGE, payload);
  }
}
