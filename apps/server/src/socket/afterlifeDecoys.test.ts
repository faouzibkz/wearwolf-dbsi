import { describe, expect, it, vi } from "vitest";
import { GameEngine } from "@loupgarou/game-engine";
import { SOCKET_EVENTS, type AfterlifeRoomStatePayload, type RoleId } from "@loupgarou/shared";

// Same stub as afterlife.test.ts: broadcast.js pulls in Prisma-backed persistence.
vi.mock("../db/persistence.js", () => ({ persistGame: vi.fn() }));

import { computeDecoyRoles, type DecoyPlayer } from "./afterlifeDecoys.js";
import { pushAfterlifeRoomState } from "./afterlife.js";
import { gameRegistry } from "../gameRegistry.js";

/** Deterministic RNG so failures are reproducible. */
function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

function multiset(roles: Iterable<RoleId>): string {
  return [...roles].sort().join(",");
}

/**
 * The fewest players who MUST be shown their own true role, given the role
 * counts: if one role is held by more than half the players, its holders
 * can't all get a different decoy without breaking the counts.
 */
function minUnavoidableTrue(roles: RoleId[]): number {
  const counts = new Map<RoleId, number>();
  for (const r of roles) counts.set(r, (counts.get(r) ?? 0) + 1);
  const max = Math.max(0, ...counts.values());
  return Math.max(0, 2 * max - roles.length);
}

const sample: DecoyPlayer[] = [
  { id: "a", roleId: "LOUP_GAROU" },
  { id: "b", roleId: "LOUP_GAROU" },
  { id: "c", roleId: "SORCIERE" },
  { id: "d", roleId: "VOYANTE" },
  { id: "e", roleId: "VILLAGEOIS" },
  { id: "f", roleId: "VILLAGEOIS" },
  { id: "g", roleId: "CHASSEUR" },
];

describe("computeDecoyRoles", () => {
  it("keeps the exact role counts and shows nobody their own role when possible", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const decoys = computeDecoyRoles(sample, null, seeded(seed));
      expect(decoys.size).toBe(sample.length);
      expect(multiset(decoys.values())).toBe(multiset(sample.map((p) => p.roleId)));
      for (const p of sample) expect(decoys.get(p.id)).not.toBe(p.roleId);
    }
  });

  it("is stable: feeding the previous result back changes nothing", () => {
    const first = computeDecoyRoles(sample, null, seeded(7));
    const second = computeDecoyRoles(sample, first, seeded(99));
    expect([...second]).toEqual([...first]);
  });

  it("after a death, keeps every decoy it can and still matches the real counts", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const before = computeDecoyRoles(sample, null, seeded(seed));
      const survivors = sample.filter((p) => p.id !== "c"); // the Sorcière dies
      const after = computeDecoyRoles(survivors, before, seeded(seed + 1000));
      expect(after.size).toBe(survivors.length);
      expect(after.has("c")).toBe(false);
      expect(multiset(after.values())).toBe(multiset(survivors.map((p) => p.roleId)));
      for (const p of survivors) expect(after.get(p.id)).not.toBe(p.roleId);
      // At most 2 survivors' decoys move (the one that showed "Sorcière",
      // plus possibly one swap partner to avoid showing a true role).
      const moved = survivors.filter((p) => after.get(p.id) !== before.get(p.id)).length;
      expect(moved).toBeLessThanOrEqual(2);
    }
  });

  it("when villagers are the majority, shows the bare minimum of true roles", () => {
    const villagerHeavy: DecoyPlayer[] = [
      { id: "a", roleId: "LOUP_GAROU" },
      { id: "b", roleId: "VOYANTE" },
      { id: "c", roleId: "VILLAGEOIS" },
      { id: "d", roleId: "VILLAGEOIS" },
      { id: "e", roleId: "VILLAGEOIS" },
      { id: "f", roleId: "VILLAGEOIS" },
    ];
    const bound = minUnavoidableTrue(villagerHeavy.map((p) => p.roleId)); // 2
    expect(bound).toBe(2);
    for (let seed = 1; seed <= 200; seed++) {
      const decoys = computeDecoyRoles(villagerHeavy, null, seeded(seed));
      expect(multiset(decoys.values())).toBe(multiset(villagerHeavy.map((p) => p.roleId)));
      const shownTrue = villagerHeavy.filter((p) => decoys.get(p.id) === p.roleId);
      expect(shownTrue.length).toBe(bound);
      // Only villagers can be shown "true" — the wolf and the seer never are.
      for (const p of shownTrue) expect(p.roleId).toBe("VILLAGEOIS");
    }
  });

  it("falls back gracefully when a true role can't be avoided (everyone has the same role)", () => {
    const allVillagers: DecoyPlayer[] = ["a", "b", "c"].map((id) => ({ id, roleId: "VILLAGEOIS" }));
    const decoys = computeDecoyRoles(allVillagers, null, seeded(3));
    expect([...decoys.values()]).toEqual(["VILLAGEOIS", "VILLAGEOIS", "VILLAGEOIS"]);
  });

  it("handles an empty set", () => {
    expect(computeDecoyRoles([], null).size).toBe(0);
  });
});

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

/** 8 players, 2 wolves, plays to the first night death; returns the dead player's id. */
function bootWithOneDeath() {
  const names = ["Chef", "P1", "P2", "P3", "P4", "P5", "P6", "P7"];
  const engine = GameEngine.createGame({ roleCounts: { LOUP_GAROU: 2, SORCIERE: 0, VOYANTE: 1, CHASSEUR: 0 } as any });
  const ids: Record<string, string> = {};
  for (const n of names) ids[n] = engine.addPlayer(n).id;
  engine.startGame();
  const roles = new Map(engine.getAdminRoles().map((r) => [r.playerId, r.roleId]));
  const allIds = names.map((n) => ids[n]!);
  const wolfIds = allIds.filter((id) => roles.get(id) === "LOUP_GAROU");
  const victimId = allIds.find((id) => !wolfIds.includes(id) && id !== ids.Chef!)!;

  engine.volunteerForChef(ids.Chef!);
  engine.forceStartChefDebate();
  engine.advanceChefSpeaker();
  for (const n of names.slice(1)) engine.castChefVote(ids[n]!, ids.Chef!);
  engine.tallyChefVoteAndProceed();
  engine.proceedFromChefRevealToDiscussion();
  engine.endDay1Discussion();
  for (const w of wolfIds) engine.submitNightAction(w, "KILL_VOTE", victimId);
  engine.resolveNightAndProceed();
  return { engine, ids, victimId, roles };
}

describe("pushAfterlifeRoomState with a marked player", () => {
  it("an unmarked dead player sees every true role (unchanged behaviour)", () => {
    const { engine, victimId, roles } = bootWithOneDeath();
    const { io, emitted } = fakeIo();
    pushAfterlifeRoomState(io, engine);
    const sent = emitted.find((e) => e.room === `player:${victimId}` && e.event === SOCKET_EVENTS.AFTERLIFE_ROOM_STATE);
    const payload = sent!.payload as AfterlifeRoomStatePayload;
    for (const p of payload.allPlayers) expect(p.roleId).toBe(roles.get(p.id));
  });

  it("a marked dead player sees true roles for marked + dead players, decoys for living unmarked ones", () => {
    const { engine, ids, victimId, roles } = bootWithOneDeath();
    const code = engine.getCode();
    gameRegistry.toggleMark(code, victimId);
    gameRegistry.toggleMark(code, ids.P7!); // a second marked player, still alive
    try {
      const { io, emitted } = fakeIo();
      pushAfterlifeRoomState(io, engine);
      const sent = emitted.find((e) => e.room === `player:${victimId}` && e.event === SOCKET_EVENTS.AFTERLIFE_ROOM_STATE);
      const payload = sent!.payload as AfterlifeRoomStatePayload;
      const marked = new Set([victimId, ids.P7!]);

      const decoyed = payload.allPlayers.filter((p) => p.isAlive && !marked.has(p.id));
      // Marked and dead: always the truth.
      for (const p of payload.allPlayers.filter((p) => !decoyed.includes(p))) {
        expect(p.roleId).toBe(roles.get(p.id));
      }
      // Living unmarked: same role counts as reality, nobody shown their own role.
      expect(multiset(decoyed.map((p) => p.roleId))).toBe(multiset(decoyed.map((p) => roles.get(p.id)!)));
      const shownTrue = decoyed.filter((p) => p.roleId === roles.get(p.id)).length;
      expect(shownTrue).toBe(minUnavoidableTrue(decoyed.map((p) => roles.get(p.id)!)));

      // Stable across broadcasts.
      const { io: io2, emitted: emitted2 } = fakeIo();
      pushAfterlifeRoomState(io2, engine);
      const again = emitted2.find((e) => e.room === `player:${victimId}`)!.payload as AfterlifeRoomStatePayload;
      expect(again.allPlayers).toEqual(payload.allPlayers);
    } finally {
      gameRegistry.remove(code);
    }
  });

  it("unmarking restores the true view", () => {
    const { engine, victimId, roles } = bootWithOneDeath();
    const code = engine.getCode();
    gameRegistry.toggleMark(code, victimId);
    gameRegistry.toggleMark(code, victimId);
    const { io, emitted } = fakeIo();
    pushAfterlifeRoomState(io, engine);
    const payload = emitted.find((e) => e.room === `player:${victimId}`)!.payload as AfterlifeRoomStatePayload;
    for (const p of payload.allPlayers) expect(p.roleId).toBe(roles.get(p.id));
  });
});

describe("gameRegistry spectators", () => {
  it("lists each account once and drops a closed tab", () => {
    gameRegistry.addSpectator("ZZZZ1", "s1", "u1", "Alice");
    gameRegistry.addSpectator("ZZZZ1", "s2", "u2", "Bob");
    gameRegistry.addSpectator("ZZZZ1", "s3", "u1", "Alice"); // Alice's 2nd tab
    expect(gameRegistry.getSpectatorNames("zzzz1")).toEqual(["Alice", "Bob"]);
    expect(gameRegistry.removeSpectator("ZZZZ1", "s1")).toBe(true);
    expect(gameRegistry.getSpectatorNames("ZZZZ1").sort()).toEqual(["Alice", "Bob"]); // 2nd tab still open
    gameRegistry.removeSpectator("ZZZZ1", "s3");
    expect(gameRegistry.getSpectatorNames("ZZZZ1")).toEqual(["Bob"]);
    expect(gameRegistry.removeSpectator("ZZZZ1", "nope")).toBe(false);
    gameRegistry.remove("ZZZZ1");
    expect(gameRegistry.getSpectatorNames("ZZZZ1")).toEqual([]);
  });
});
