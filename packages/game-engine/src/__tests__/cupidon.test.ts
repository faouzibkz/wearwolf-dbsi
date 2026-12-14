import type { GameConfig, RoleId } from "@loupgarou/shared";
import { describe, expect, it } from "vitest";
import { GameEngine } from "../engine/GameEngine";
import { castDayVotesInOrder, seededRng } from "./helpers";

/**
 * 14 déc. 2026 — Cupidon + the lovers. Everything here goes through the
 * public GameEngine API only (same as the real server does).
 */
function bootToNight1(
  names: string[],
  roleCounts: Partial<Record<RoleId, number>>,
  seed = 7,
  extra: Partial<GameConfig> = {},
) {
  const engine = GameEngine.createGame({ roleCounts, chefVoteBonusThreshold: 99, ...extra }, seededRng(seed));
  const ids: Record<string, string> = {};
  for (const n of names) ids[n] = engine.addPlayer(n).id;
  engine.startGame();
  engine.volunteerForChef(ids[names[0]!]!);
  engine.forceStartChefDebate();
  engine.advanceChefSpeaker();
  for (const n of names.slice(1)) engine.castChefVote(ids[n]!, ids[names[0]!]!);
  engine.tallyChefVoteAndProceed();
  engine.proceedFromChefRevealToDiscussion();
  engine.endDay1Discussion();
  const roles = new Map(engine.getAdminRoles().map((r) => [r.playerId, r.roleId]));
  const holder = (roleId: RoleId) => [...roles.entries()].filter(([, r]) => r === roleId).map(([id]) => id);
  return { engine, ids, roles, holder };
}

const NAMES = ["A", "B", "C", "D", "E", "F", "G", "H"];

function alive(engine: GameEngine, id: string): boolean {
  return engine.getPlayers().find((p) => p.id === id)!.isAlive;
}

/** The Chef ("A" here) may be among the dead: hand the title on, as the real game requires. */
function settleChefSuccession(engine: GameEngine): void {
  const deadChef = engine.getPendingChefSuccessionDeadChefId();
  if (!deadChef) return;
  const successor = engine.getPlayers().find((p) => p.isAlive)!;
  engine.chooseChefSuccessor(deadChef, successor.id);
}

describe("Cupidon — forming the couple", () => {
  it("prompts Cupidon on night 1 with every living player, himself included", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const prompt = engine.getNightPrompts().find((p) => p.player.id === cupidonId)!;
    expect(prompt.request.actionType).toBe("LINK_LOVERS");
    expect(prompt.request.eligibleTargetIds).toContain(cupidonId);
    expect(prompt.request.eligibleTargetIds).toHaveLength(NAMES.length);
  });

  it("can link himself with another player; each lover learns only the partner's name, once", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const other = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(cupidonId, "LINK_LOVERS", cupidonId, undefined, other);

    expect(engine.getLovers()).toEqual({ cupidonId, loverIds: [cupidonId, other] });
    expect(engine.getPrivateRoleExtras(cupidonId).lover?.partnerId).toBe(other);
    expect(engine.getPrivateRoleExtras(other).lover?.partnerId).toBe(cupidonId);
    expect(engine.getPrivateRoleExtras(cupidonId).cupidonCouple?.map((c) => c.id)).toEqual([cupidonId, other]);
    // Nothing leaks to an uninvolved player.
    const bystander = holder("VILLAGEOIS")[1]!;
    expect(engine.getPrivateRoleExtras(bystander)).toEqual({});
    // The private notice fires exactly once.
    expect(engine.consumeLoversLinkedNotice()).toEqual([cupidonId, other]);
    expect(engine.consumeLoversLinkedNotice()).toBeNull();
    // His prompt is gone once he has acted.
    expect(engine.getNightPrompts().some((p) => p.player.id === cupidonId)).toBe(false);
  });

  it("can link two other players and then just knows the couple", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [v1, v2] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    expect(engine.getPrivateRoleExtras(cupidonId).lover).toBeUndefined();
    expect(engine.getPrivateRoleExtras(cupidonId).cupidonCouple?.map((c) => c.id)).toEqual([v1, v2]);
  });

  it("rejects bad choices without consuming his turn", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const v1 = holder("VILLAGEOIS")[0]!;
    expect(() => engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v1)).toThrow();
    expect(() => engine.submitNightAction(cupidonId, "LINK_LOVERS", v1)).toThrow();
    expect(() => engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, "nobody")).toThrow();
    expect(engine.getLovers()).toBeNull();
    // Still prompted: he can retry.
    expect(engine.getNightPrompts().some((p) => p.player.id === cupidonId)).toBe(true);
  });

  it("links a random couple at the end of night 1 if he never chose", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const { engine } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 }, seed);
      engine.resolveNightAndProceed();
      const lovers = engine.getLovers();
      expect(lovers).not.toBeNull();
      expect(lovers!.loverIds[0]).not.toBe(lovers!.loverIds[1]);
      expect(engine.consumeLoversLinkedNotice()).toEqual(lovers!.loverIds);
    }
  });

  it("random couple also forms when a SEQUENTIAL step times out (forced SKIP)", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 }, 7, {
      nightMode: "SEQUENTIAL",
    });
    expect(engine.getCurrentNightStepRoleIds()).toEqual(["CUPIDON"]); // first step of the night
    engine.forceAdvanceNightStep(); // Cupidon AFK -> SKIP
    expect(engine.getLovers()).toBeNull(); // not yet: formed at night resolution
    // Wolf step: kill nobody useful, just time out too.
    while (engine.getPhase() === "NIGHT") engine.forceAdvanceNightStep();
    expect(engine.getLovers()).not.toBeNull();
    expect(holder("CUPIDON")).toHaveLength(1);
  });

  it("is never prompted again after night 1 (so the Loup vert can never re-link anyone)", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [v1, v2, v3] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    engine.resolveNightAndProceed();
    engine.proceedFromMorningToDay();
    engine.endDayDiscussion();
    const votes: Record<string, string> = {};
    for (const p of engine.getPlayers()) if (p.id !== v3) votes[p.id] = v3!;
    castDayVotesInOrder(engine, votes);
    settleChefSuccession(engine);
    engine.proceedFromDayVoteResultToNight();
    expect(engine.getPhase()).toBe("NIGHT");
    expect(engine.getNightPrompts().some((p) => p.request.actionType === "LINK_LOVERS")).toBe(false);
    expect(() => engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2)).toThrow();
  });

  it("refuses to start a game with two Cupidons", () => {
    const engine = GameEngine.createGame({ roleCounts: { CUPIDON: 2 } }, seededRng(1));
    for (const n of NAMES) engine.addPlayer(n);
    expect(() => engine.startGame()).toThrow(/un seul Cupidon/);
  });
});

describe("Cupidon — death by grief", () => {
  it("the partner dies of grief when a lover is killed at night (only the grief death is flagged)", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const wolf = holder("LOUP_GAROU")[0]!;
    const [v1, v2] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    engine.submitNightAction(wolf, "KILL_VOTE", v1);
    engine.resolveNightAndProceed();

    expect(alive(engine, v1!)).toBe(false);
    expect(alive(engine, v2!)).toBe(false);
    const deaths = engine.getPublicState().lastDeaths;
    expect(deaths.find((d) => d.playerId === v1)!.diedOfGrief).toBeUndefined();
    expect(deaths.find((d) => d.playerId === v2)!.diedOfGrief).toBe(true);
    expect(engine.getPlayers().find((p) => p.id === v2)!.deathCause).toBe("LOVER_GRIEF");
    expect(engine.getLoversRoomMemberIds()).toEqual([]);
  });

  it("the partner dies of grief when a lover is voted out during the day", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [v1, v2] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    engine.resolveNightAndProceed();
    engine.proceedFromMorningToDay();
    engine.endDayDiscussion();
    const votes: Record<string, string> = {};
    for (const p of engine.getPlayers()) if (p.id !== v1) votes[p.id] = v1!;
    castDayVotesInOrder(engine, votes);
    expect(alive(engine, v1!)).toBe(false);
    expect(alive(engine, v2!)).toBe(false);
    expect(engine.getPlayers().find((p) => p.id === v2)!.deathCause).toBe("LOVER_GRIEF");
  });

  it("a Chasseur who dies of grief still gets his shot", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1, CHASSEUR: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const wolf = holder("LOUP_GAROU")[0]!;
    const chasseur = holder("CHASSEUR")[0]!;
    const v1 = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, chasseur);
    engine.submitNightAction(wolf, "KILL_VOTE", v1);
    const result = engine.resolveNightAndProceed();
    expect(result.blocked).toBe(true);
    expect(engine.getPendingChasseurShooterIds()).toEqual([chasseur]);
    engine.submitChasseurShot(chasseur, wolf);
    settleChefSuccession(engine);
    expect(alive(engine, wolf)).toBe(false);
    expect(engine.getPhase()).toBe("ENDED");
    expect(engine.getPublicState().winner).toBe("VILLAGE");
  });

  it("both lovers killed the same night keep their own causes (no double death)", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1, SORCIERE: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const wolf = holder("LOUP_GAROU")[0]!;
    const sorciere = holder("SORCIERE")[0]!;
    const [v1, v2] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    engine.submitNightAction(wolf, "KILL_VOTE", v1);
    engine.submitNightAction(sorciere, "POISON", v2);
    engine.resolveNightAndProceed();
    const byId = new Map(engine.getPlayers().map((p) => [p.id, p]));
    expect(byId.get(v1!)!.deathCause).toBe("LOUP_GAROU_ATTACK");
    expect(byId.get(v2!)!.deathCause).toBe("SORCIERE_POISON");
    expect(engine.getPublicState().lastDeaths).toHaveLength(2);
  });

  it("the lovers' chat is open to exactly the two lovers while both live", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [v1, v2] = holder("VILLAGEOIS");
    expect(engine.getLoversRoomMemberIds()).toEqual([]);
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    expect(engine.getLoversRoomMemberIds()).toEqual([v1, v2]);
  });
});

describe("Cupidon — victory", () => {
  it("a mixed couple (wolf + villager) blocks both camps and wins when they are the last two alive", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 2 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [wolfLover, otherWolf] = holder("LOUP_GAROU");
    const villagerLover = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(cupidonId, "LINK_LOVERS", wolfLover, undefined, villagerLover);
    engine.resolveNightAndProceed(); // nobody voted -> nobody dies
    expect(engine.getPhase()).toBe("MORNING");

    // Kill everyone else one by one. Wolves would have parity long before
    // the end, and the village would win once the other wolf is gone —
    // neither may happen while the mixed couple is alive.
    const others = engine.getPlayers().filter((p) => p.id !== wolfLover && p.id !== villagerLover);
    const order = [otherWolf!, ...others.map((p) => p.id).filter((id) => id !== otherWolf)];
    for (const id of order.slice(0, -1)) {
      engine.adminKillPlayer(id);
      expect(engine.getPhase()).not.toBe("ENDED");
    }
    engine.adminKillPlayer(order[order.length - 1]!);
    expect(engine.getPhase()).toBe("ENDED");
    expect(engine.getPublicState().winner).toBe("AMOUREUX");

    const summaries = new Map(engine.getFinalPlayerSummaries().map((s) => [s.playerId, s]));
    expect(summaries.get(wolfLover!)!.team).toBe("AMOUREUX");
    expect(summaries.get(villagerLover)!.team).toBe("AMOUREUX");
    expect(summaries.get(otherWolf!)!.team).toBe("LOUPS");
    expect(engine.getEndGameStats().loverIds).toEqual([wolfLover, villagerLover]);
  });

  it("a mixed couple's death lets the remaining camp win normally (lovers count as losers)", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 2 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [wolfLover] = holder("LOUP_GAROU");
    const villagerLover = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(cupidonId, "LINK_LOVERS", wolfLover, undefined, villagerLover);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(wolfLover!); // villager lover dies of grief
    settleChefSuccession(engine);
    expect(alive(engine, villagerLover)).toBe(false);
    expect(engine.getPhase()).not.toBe("ENDED"); // one wolf still alive
    const remainingWolf = holder("LOUP_GAROU").find((id) => alive(engine, id))!;
    engine.adminKillPlayer(remainingWolf);
    settleChefSuccession(engine);
    expect(engine.getPublicState().winner).toBe("VILLAGE");
    const summaries = new Map(engine.getFinalPlayerSummaries().map((s) => [s.playerId, s]));
    expect(summaries.get(villagerLover)!.team).toBe("AMOUREUX");
  });

  it("a same-team couple changes nothing: they win with their camp", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [v1, v2] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(holder("LOUP_GAROU")[0]!);
    expect(engine.getPublicState().winner).toBe("VILLAGE");
    const summaries = new Map(engine.getFinalPlayerSummaries().map((s) => [s.playerId, s]));
    expect(summaries.get(v1!)!.team).toBe("VILLAGE");
    expect(summaries.get(v2!)!.team).toBe("VILLAGE");
  });

  it("a couple becomes mixed when a Mowgli lover turns wolf", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1, MOWGLI: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const mowgli = holder("MOWGLI")[0]!;
    const [v1, father] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", mowgli, undefined, v1);
    engine.submitNightAction(mowgli, "CHOOSE_FATHER", father);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(father!); // Mowgli -> Loup-garou: couple is now wolf + villager
    expect(engine.getPlayers().find((p) => p.id === mowgli)!.roleId).toBe("LOUP_GAROU");
    // The real wolf dying would normally end the game for the village —
    // not while the (now mixed) couple lives.
    engine.adminKillPlayer(holder("LOUP_GAROU")[0]!);
    expect(engine.getPhase()).not.toBe("ENDED");
  });
});

describe("Cupidon — persistence", () => {
  it("serialize/deserialize keeps the couple; an old save without one loads as no couple", () => {
    const { engine, holder } = bootToNight1(NAMES, { CUPIDON: 1, LOUP_GAROU: 1 });
    const cupidonId = holder("CUPIDON")[0]!;
    const [v1, v2] = holder("VILLAGEOIS");
    engine.submitNightAction(cupidonId, "LINK_LOVERS", v1, undefined, v2);
    const restored = GameEngine.deserialize(JSON.parse(JSON.stringify(engine.serialize())));
    expect(restored.getLovers()).toEqual(engine.getLovers());

    const old = JSON.parse(JSON.stringify(engine.serialize()));
    delete old.lovers;
    delete old.pendingLoversLinkedNotice;
    const restoredOld = GameEngine.deserialize(old);
    expect(restoredOld.getLovers()).toBeNull();
    expect(restoredOld.consumeLoversLinkedNotice()).toBeNull();
  });
});
