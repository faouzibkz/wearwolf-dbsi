import { describe, expect, it, vi } from "vitest";
import { GameEngine } from "@loupgarou/game-engine";
import { SOCKET_EVENTS } from "@loupgarou/shared";

vi.mock("../db/persistence.js", () => ({ persistGame: vi.fn() }));

import { broadcastGameState } from "./broadcast.js";

function fakeIo() {
  const emitted: { room: string; event: string; payload: any }[] = [];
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

/** 29 déc. 2026 — the bettor alone hears his result; the village only gets the anonymous warning. */
describe("Parieur notices", () => {
  it("tells only him the result, once; the room only learns that someone is one bet away", () => {
    const engine = GameEngine.createGame({ roleCounts: { PARIEUR: 1, LOUP_GAROU: 1 } });
    const ids = ["A", "B", "C", "D", "E", "F"].map((n) => engine.addPlayer(n).id);
    engine.startGame();
    const roleOf = (r: string) => engine.getAdminRoles().filter((x) => x.roleId === r).map((x) => x.playerId);
    const [chef, victim] = roleOf("VILLAGEOIS") as [string, string];
    engine.volunteerForChef(chef);
    engine.forceStartChefDebate();
    engine.advanceChefSpeaker();
    for (const id of ids) if (id !== chef) engine.castChefVote(id, chef);
    engine.tallyChefVoteAndProceed();
    engine.proceedFromChefRevealToDiscussion();
    engine.endDay1Discussion();
    const bettor = roleOf("PARIEUR")[0]!;
    engine.submitNightAction(bettor, "PLACE_BET", victim);
    engine.submitNightAction(roleOf("LOUP_GAROU")[0]!, "KILL_VOTE", victim);
    engine.resolveNightAndProceed();

    const { io, emitted } = fakeIo();
    broadcastGameState(io, engine);
    const dice = emitted.filter((e) => e.event === SOCKET_EVENTS.NOTIFICATION && e.payload.message.startsWith("🎲"));
    expect(dice.map((e) => e.room)).toEqual([`player:${bettor}`]);
    expect(dice[0]!.payload.message).toContain("(1/2)");
    const pub = emitted.find((e) => e.event === SOCKET_EVENTS.GAME_STATE)!.payload;
    expect(pub.parieurOneBetAway).toBe(true);
    expect(pub.players.find((p: any) => p.id === bettor).revealedRoleId).toBeUndefined();

    emitted.length = 0;
    broadcastGameState(io, engine);
    expect(emitted.filter((e) => e.event === SOCKET_EVENTS.NOTIFICATION)).toEqual([]);
  });
});
