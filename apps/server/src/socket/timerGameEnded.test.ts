import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameEngine } from "@loupgarou/game-engine";
import { SOCKET_EVENTS } from "@loupgarou/shared";

// Every Prisma model method resolves to an empty value: GAME_ENDED kicks off
// the fire-and-forget history/rating/XP writes, which must not reject here.
vi.mock("../db/prisma.js", () => {
  const anyMethod = () => vi.fn().mockResolvedValue([]);
  const model = new Proxy({}, { get: () => anyMethod() });
  return {
    prisma: new Proxy(
      { $transaction: vi.fn().mockResolvedValue([]) },
      { get: (target: Record<string, unknown>, key: string) => target[key] ?? model },
    ),
  };
});

import { sync } from "./handlers.js";

function fakeIo() {
  const emitted: { room: string; event: string }[] = [];
  const io = {
    to(room: string) {
      return {
        emit(event: string) {
          emitted.push({ room, event });
        },
      };
    },
  };
  return { io: io as any, emitted };
}

/**
 * 14 déc. 2026 — regression: a game that ENDED because a timer ran out
 * (here: the night timer resolving the wolves' winning kill) never sent
 * GAME_ENDED — no end screen, no MVP vote — until someone happened to act
 * again. Timer callbacks now go through the same sync() as every action.
 */
describe("a game ended by a timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits GAME_ENDED to the room exactly once", () => {
    const engine = GameEngine.createGame({ roleCounts: { LOUP_GAROU: 2 } as any });
    const ids: string[] = [];
    for (const n of ["A", "B", "C", "D"]) ids.push(engine.addPlayer(n).id);
    engine.startGame();
    engine.volunteerForChef(ids[0]!);
    engine.forceStartChefDebate();
    engine.advanceChefSpeaker();
    for (const id of ids.slice(1)) engine.castChefVote(id, ids[0]!);
    engine.tallyChefVoteAndProceed();
    engine.proceedFromChefRevealToDiscussion();
    engine.endDay1Discussion();
    expect(engine.getPhase()).toBe("NIGHT");

    const { io, emitted } = fakeIo();
    sync(io, engine); // arms the night timer

    // Both wolves pick a villager, straight on the engine (no sync): the
    // night is then resolved by the TIMER, not by any handler.
    const roles = new Map(engine.getAdminRoles().map((r) => [r.playerId, r.roleId]));
    const wolves = ids.filter((id) => roles.get(id) === "LOUP_GAROU");
    const victim = ids.find((id) => roles.get(id) !== "LOUP_GAROU")!;
    for (const w of wolves) engine.submitNightAction(w, "KILL_VOTE", victim);
    emitted.length = 0;

    // Let timers run (night step(s), then the resolution) — 10 s at a
    // time, up to 10 minutes of game time.
    for (let i = 0; i < 60 && engine.getPhase() !== "ENDED"; i++) vi.advanceTimersByTime(10_000);

    expect(engine.getPhase()).toBe("ENDED");
    expect(engine.getPublicState().winner).toBe("LOUPS");
    const ended = emitted.filter((e) => e.event === SOCKET_EVENTS.GAME_ENDED);
    expect(ended).toEqual([{ room: `game:${engine.getCode()}`, event: SOCKET_EVENTS.GAME_ENDED }]);
    expect(emitted.some((e) => e.event === SOCKET_EVENTS.MVP_STATE)).toBe(true);
  });
});
