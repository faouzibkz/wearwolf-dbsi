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

/** 14 déc. 2026 — the heir alone is told what he inherited, and gets his new role card. */
describe("Héritier private notice", () => {
  it("tells only the heir, once, and re-sends his role", () => {
    const engine = GameEngine.createGame({ roleCounts: { HERITIER: 1, LOUP_GAROU: 1, VOYANTE: 1 } });
    const ids = ["A", "B", "C", "D", "E", "F"].map((n) => engine.addPlayer(n).id);
    engine.startGame();
    const roleOf = (r: string) => engine.getAdminRoles().filter((x) => x.roleId === r).map((x) => x.playerId);
    const chef = roleOf("VILLAGEOIS")[0]!;
    engine.volunteerForChef(chef);
    engine.forceStartChefDebate();
    engine.advanceChefSpeaker();
    for (const id of ids) if (id !== chef) engine.castChefVote(id, chef);
    engine.tallyChefVoteAndProceed();
    engine.proceedFromChefRevealToDiscussion();
    engine.endDay1Discussion();
    const heir = roleOf("HERITIER")[0]!;
    const voyante = roleOf("VOYANTE")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", voyante);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(voyante);

    const { io, emitted } = fakeIo();
    broadcastGameState(io, engine);
    const notices = emitted.filter((e) => e.event === SOCKET_EVENTS.NOTIFICATION && e.payload.message.startsWith("🧬"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.room).toBe(`player:${heir}`);
    expect(notices[0]!.payload.message).toContain("Voyante");
    const roleCards = emitted.filter((e) => e.event === SOCKET_EVENTS.ROLE_ASSIGNED);
    expect(roleCards).toEqual([
      { room: `player:${heir}`, event: SOCKET_EVENTS.ROLE_ASSIGNED, payload: { playerId: heir, roleId: "VOYANTE", wolfTeammates: [] } },
    ]);
    // The room's public state never shows the living heir's role.
    const pub = emitted.find((e) => e.event === SOCKET_EVENTS.GAME_STATE)!.payload;
    expect(pub.players.find((p: any) => p.id === heir).revealedRoleId).toBeUndefined();

    emitted.length = 0;
    broadcastGameState(io, engine);
    expect(emitted.filter((e) => e.event === SOCKET_EVENTS.ROLE_ASSIGNED)).toEqual([]);
  });
});
