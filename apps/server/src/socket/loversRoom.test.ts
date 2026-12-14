import { describe, expect, it, vi } from "vitest";
import { GameEngine } from "@loupgarou/game-engine";
import { SOCKET_EVENTS, type LoversRoomStatePayload } from "@loupgarou/shared";

// loversRoom.ts -> broadcast.ts -> db/persistence.ts -> Prisma: stub it, as wolfRoom.test.ts does.
vi.mock("../db/persistence.js", () => ({ persistGame: vi.fn() }));

import { pushLoversRoomState, relayLoversChatMessage } from "./loversRoom.js";
import { broadcastGameState } from "./broadcast.js";

function fakeIo() {
  const emitted: { room: string; event: string; payload: unknown }[] = [];
  const io = {
    to(room: string) {
      return {
        emit(event: string, payload: unknown) {
          emitted.push({ room, event, payload });
        },
      };
    },
  };
  return { io: io as any, emitted };
}

/** 6 players, 1 wolf, 1 Cupidon; booted to NIGHT 1. */
function bootToNight1() {
  const names = ["Chef", "P2", "P3", "P4", "P5", "P6"];
  const engine = GameEngine.createGame({ roleCounts: { LOUP_GAROU: 1, CUPIDON: 1 } });
  const ids: Record<string, string> = {};
  for (const n of names) ids[n] = engine.addPlayer(n).id;
  engine.startGame();
  engine.volunteerForChef(ids.Chef!);
  engine.forceStartChefDebate();
  engine.advanceChefSpeaker();
  for (const n of names.slice(1)) engine.castChefVote(ids[n]!, ids.Chef!);
  engine.tallyChefVoteAndProceed();
  engine.proceedFromChefRevealToDiscussion();
  engine.endDay1Discussion();
  expect(engine.getPhase()).toBe("NIGHT");
  const roles = new Map(engine.getAdminRoles().map((r) => [r.playerId, r.roleId]));
  const byRole = (roleId: string) => [...roles.entries()].filter(([, r]) => r === roleId).map(([id]) => id);
  return { engine, cupidon: byRole("CUPIDON")[0]!, villagers: byRole("VILLAGEOIS"), wolf: byRole("LOUP_GAROU")[0]! };
}

describe("lovers room (Cupidon's couple chat)", () => {
  it("pushes nothing before the couple exists", () => {
    const { engine } = bootToNight1();
    const { io, emitted } = fakeIo();
    pushLoversRoomState(io, engine);
    expect(emitted).toEqual([]);
  });

  it("is pushed to exactly the two lovers at night, and relays only between them, keeping history", () => {
    const { engine, cupidon, villagers, wolf } = bootToNight1();
    const [a, b] = villagers;
    engine.submitNightAction(cupidon, "LINK_LOVERS", a, undefined, b);
    const { io, emitted } = fakeIo();

    pushLoversRoomState(io, engine);
    expect(emitted.map((e) => e.room).sort()).toEqual([`player:${a}`, `player:${b}`].sort());
    expect(emitted.every((e) => e.event === SOCKET_EVENTS.LOVERS_ROOM_STATE)).toBe(true);

    emitted.length = 0;
    relayLoversChatMessage(io, engine, a!, "  coucou  ");
    expect(emitted.map((e) => e.room).sort()).toEqual([`player:${a}`, `player:${b}`].sort());
    expect((emitted[0]!.payload as { message: string }).message).toBe("coucou");

    // Outsiders (Cupidon himself, the wolf) can't write in it.
    expect(() => relayLoversChatMessage(io, engine, cupidon, "hack")).toThrow();
    expect(() => relayLoversChatMessage(io, engine, wolf, "hack")).toThrow();
    // Empty messages are refused.
    expect(() => relayLoversChatMessage(io, engine, a!, "   ")).toThrow();

    // History survives a reload: the next room push carries it.
    emitted.length = 0;
    pushLoversRoomState(io, engine);
    const payload = emitted[0]!.payload as LoversRoomStatePayload;
    expect(payload.messages.map((m) => m.message)).toEqual(["coucou"]);
  });

  it("is closed during the day", () => {
    const { engine, cupidon, villagers } = bootToNight1();
    const [a, b] = villagers;
    engine.submitNightAction(cupidon, "LINK_LOVERS", a, undefined, b);
    engine.resolveNightAndProceed();
    expect(engine.getPhase()).toBe("MORNING");
    const { io, emitted } = fakeIo();
    pushLoversRoomState(io, engine);
    expect(emitted).toEqual([]);
    expect(() => relayLoversChatMessage(io, engine, a!, "jour")).toThrow(/que la nuit/);
  });

  it("tells each lover privately, once, who they love — and nothing to the room", () => {
    const { engine, cupidon, villagers } = bootToNight1();
    const [a, b] = villagers;
    engine.submitNightAction(cupidon, "LINK_LOVERS", a, undefined, b);
    const { io, emitted } = fakeIo();
    broadcastGameState(io, engine);
    const notices = emitted.filter((e) => e.event === SOCKET_EVENTS.NOTIFICATION);
    expect(notices.map((n) => n.room).sort()).toEqual([`player:${a}`, `player:${b}`].sort());
    expect(notices.every((n) => (n.payload as { message: string }).message.startsWith("💘"))).toBe(true);
    // The public state never names the couple.
    const gameState = emitted.find((e) => e.event === SOCKET_EVENTS.GAME_STATE)!.payload;
    expect(JSON.stringify(gameState)).not.toContain("lover");

    emitted.length = 0;
    broadcastGameState(io, engine);
    expect(emitted.filter((e) => e.event === SOCKET_EVENTS.NOTIFICATION)).toEqual([]);
  });
});
