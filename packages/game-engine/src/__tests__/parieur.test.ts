import { parieurBetsNeeded, type GameConfig, type RoleId } from "@loupgarou/shared";
import { describe, expect, it } from "vitest";
import { GameEngine } from "../engine/GameEngine";
import { castDayVotesInOrder, seededRng } from "./helpers";

/** 29 déc. 2026 — Le Parieur, through the public GameEngine API only. */
function boot(roleCounts: Partial<Record<RoleId, number>>, config: Partial<GameConfig> = {}, n = 9, seed = 7) {
  const engine = GameEngine.createGame({ roleCounts, chefVoteBonusThreshold: 99, ...config }, seededRng(seed));
  const ids = Array.from({ length: n }, (_, i) => engine.addPlayer(`P${i}`).id);
  engine.startGame();
  // A plain-villager Chef who never gets attacked keeps Chef succession out of the way.
  const chefId = engine.getAdminRoles().find((r) => r.roleId === "VILLAGEOIS")!.playerId;
  engine.volunteerForChef(chefId);
  engine.forceStartChefDebate();
  engine.advanceChefSpeaker();
  for (const id of ids) if (id !== chefId) engine.castChefVote(id, chefId);
  engine.tallyChefVoteAndProceed();
  engine.proceedFromChefRevealToDiscussion();
  engine.endDay1Discussion();
  const holders = (roleId: RoleId) =>
    engine
      .getAdminRoles()
      .filter((r) => r.roleId === roleId && r.playerId !== chefId)
      .map((r) => r.playerId);
  return { engine, ids, chefId, holders, bettor: holders("PARIEUR")[0]!, wolf: holders("LOUP_GAROU")[0]! };
}

const player = (e: GameEngine, id: string) => e.getPlayers().find((p) => p.id === id)!;
const promptFor = (e: GameEngine, id: string) => e.getNightPrompts().find((p) => p.player.id === id)?.request;
const bets = (e: GameEngine, id: string) => e.getPrivateRoleExtras(id).parieurBets;

/** One night: optional bet, optional wolf target, resolved. */
function night(e: GameEngine, bettor: string, bet: string | null, wolf: string, target: string | null) {
  if (bet) e.submitNightAction(bettor, "PLACE_BET", bet);
  if (target) e.submitNightAction(wolf, "KILL_VOTE", target);
  e.resolveNightAndProceed();
}

/** MORNING -> a day (votes `out` out, or nobody) -> the next NIGHT. */
function day(e: GameEngine, out?: string) {
  e.proceedFromMorningToDay();
  e.endDayDiscussion();
  const votes: Record<string, string> = {};
  if (out) for (const p of e.getPlayers()) if (p.isAlive && p.id !== out) votes[p.id] = out;
  castDayVotesInOrder(e, votes);
  // Without votes everyone is tied: a defence round, then an empty re-vote, then nobody dies.
  while (e.getPhase() === "TIE_DEFENSE") {
    e.endTieDefense();
    castDayVotesInOrder(e, {});
  }
  if (e.getPhase() === "DAY_VOTE_RESULT") e.proceedFromDayVoteResultToNight();
  expect(e.getPhase()).toBe("NIGHT");
}

describe("Parieur — how many bets he needs", () => {
  it("defaults to 2 up to 10 players and 3 from 11, unless the admin sets it", () => {
    expect(parieurBetsNeeded(null, 6)).toBe(2);
    expect(parieurBetsNeeded(null, 10)).toBe(2);
    expect(parieurBetsNeeded(null, 11)).toBe(3);
    expect(parieurBetsNeeded(4, 6)).toBe(4);
    for (const bad of [undefined, 0, -1, NaN]) expect(parieurBetsNeeded(bad, 11)).toBe(3);
  });

  it("uses the admin's number in a real game", () => {
    const { engine, bettor } = boot({ PARIEUR: 1, LOUP_GAROU: 1 }, { parieurBetsToWin: 5 });
    expect(bets(engine, bettor)).toEqual({ won: 0, needed: 5 });
  });

  it("refuses two Parieurs", () => {
    const e = GameEngine.createGame({ roleCounts: { PARIEUR: 2, LOUP_GAROU: 1 } });
    for (const n of ["A", "B", "C", "D", "E"]) e.addPlayer(n);
    expect(() => e.startGame()).toThrow("un seul Parieur");
  });
});

describe("Parieur — betting", () => {
  it("is prompted every night with everyone alive but himself, and his score", () => {
    const { engine, bettor } = boot({ PARIEUR: 1, LOUP_GAROU: 1 });
    const req = promptFor(engine, bettor)!;
    expect(req.actionType).toBe("PLACE_BET");
    expect(req.eligibleTargetIds).toHaveLength(8);
    expect(req.eligibleTargetIds).not.toContain(bettor);
    expect(req.context).toEqual({ won: 0, needed: 2 });
  });

  it("rejects himself, an unknown or a dead player — and he can then still bet", () => {
    const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1 });
    const [a, b] = holders("VILLAGEOIS");
    expect(() => engine.submitNightAction(bettor, "PLACE_BET", bettor)).toThrow();
    expect(() => engine.submitNightAction(bettor, "PLACE_BET", "nobody")).toThrow();
    expect(() => engine.submitNightAction(bettor, "PLACE_BET")).toThrow();
    expect(promptFor(engine, bettor)).toBeDefined();
    night(engine, bettor, b!, wolf, a!);
    day(engine);
    expect(() => engine.submitNightAction(bettor, "PLACE_BET", a!)).toThrow();
  });

  it("can't bet on the same player two nights in a row, but can again after a night's gap", () => {
    const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1 });
    const [a, b, c] = holders("VILLAGEOIS");
    night(engine, bettor, a!, wolf, null);
    day(engine);
    expect(promptFor(engine, bettor)!.eligibleTargetIds).not.toContain(a);
    expect(() => engine.submitNightAction(bettor, "PLACE_BET", a!)).toThrow("deux nuits de suite");
    night(engine, bettor, b!, wolf, c!);
    day(engine);
    expect(promptFor(engine, bettor)!.eligibleTargetIds).toContain(a);
    engine.submitNightAction(bettor, "PLACE_BET", a!);
  });

  it("no bet in time, or an explicit skip, is no bet: never a random one, and it lifts the two-nights rule", () => {
    const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1 });
    const [a, b, c] = holders("VILLAGEOIS");
    night(engine, bettor, a!, wolf, null);
    engine.consumeParieurNotice();
    day(engine);
    engine.submitNightAction(bettor, "SKIP");
    night(engine, bettor, null, wolf, b!);
    expect(engine.consumeParieurNotice()).toBeNull();
    day(engine);
    night(engine, bettor, null, wolf, c!);
    expect(engine.consumeParieurNotice()).toBeNull();
    expect(bets(engine, bettor)!.won).toBe(0);
    expect(engine.getPlayerEvents(bettor)).toHaveLength(1); // only the night-1 bet
    day(engine);
    expect(promptFor(engine, bettor)!.eligibleTargetIds).toContain(a);
  });
});

describe("Parieur — what wins a bet", () => {
  it("wins when the wolves kill his pick, loses otherwise; the score is his alone", () => {
    const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1 }, { parieurBetsToWin: 3 });
    const [a, b, c] = holders("VILLAGEOIS");
    night(engine, bettor, a!, wolf, a!);
    expect(engine.consumeParieurNotice()).toMatchObject({ playerId: bettor, correct: true, won: 1, needed: 3 });
    expect(engine.consumeParieurNotice()).toBeNull(); // one-shot
    expect(engine.getPrivateRoleExtras(c!)).toEqual({});
    expect(engine.getAdminRoles().find((r) => r.playerId === bettor)!.parieurBets).toEqual({ won: 1, needed: 3 });
    day(engine);
    night(engine, bettor, c!, wolf, b!);
    expect(engine.consumeParieurNotice()).toMatchObject({ correct: false, won: 1 });
    expect(engine.getPlayerEvents(bettor).map((e) => (e as { correct: boolean }).correct)).toEqual([true, false]);
  });

  it("counts a target saved by the Salvateur or healed by the Sorcière", () => {
    for (const saver of ["SALVATEUR", "SORCIERE"] as const) {
      const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1, [saver]: 1 });
      const a = holders("VILLAGEOIS")[0]!;
      if (saver === "SALVATEUR") engine.submitNightAction(holders(saver)[0]!, "PROTECT", a);
      engine.submitNightAction(wolf, "KILL_VOTE", a);
      if (saver === "SORCIERE") engine.submitNightAction(holders(saver)[0]!, "HEAL");
      night(engine, bettor, a, wolf, null);
      expect(player(engine, a).isAlive).toBe(true);
      expect(bets(engine, bettor)!.won).toBe(1);
    }
  });

  it("gives nothing for a death that isn't the wolves', nor on a night without an attack", () => {
    const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1, SORCIERE: 1 });
    const [a, b] = holders("VILLAGEOIS");
    engine.submitNightAction(holders("SORCIERE")[0]!, "POISON", a!);
    night(engine, bettor, a!, wolf, null);
    expect(player(engine, a!).isAlive).toBe(false);
    expect(bets(engine, bettor)!.won).toBe(0);
    day(engine);
    night(engine, bettor, b!, wolf, null);
    expect(bets(engine, bettor)!.won).toBe(0);
  });

  it("counts the wolves' final target when they change or split their votes", () => {
    const { engine, bettor, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 3 });
    const [w1, w2, w3] = holders("LOUP_GAROU");
    const [a, b] = holders("VILLAGEOIS");
    engine.submitNightAction(w1!, "KILL_VOTE", a!);
    engine.submitNightAction(w2!, "KILL_VOTE", b!);
    engine.submitNightAction(w3!, "KILL_VOTE", b!);
    night(engine, bettor, b!, w1!, null);
    expect(bets(engine, bettor)!.won).toBe(1);
  });
});

describe("Parieur — winning", () => {
  /** He wins his first bet of 2 on night 1, then it's night 2. */
  function oneAway(roles: Partial<Record<RoleId, number>> = {}, config: Partial<GameConfig> = {}) {
    const g = boot({ PARIEUR: 1, LOUP_GAROU: 1, ...roles }, config);
    const v = g.holders("VILLAGEOIS");
    night(g.engine, g.bettor, v[0]!, g.wolf, v[0]!);
    return { ...g, v };
  }

  it("warns the village, anonymously, when he is one bet away — until he dies", () => {
    const { engine, bettor } = oneAway();
    expect(engine.getPublicState().parieurOneBetAway).toBe(true);
    const pub = JSON.stringify(engine.getPublicState());
    expect(pub).not.toContain("parieurWins");
    expect(engine.getPublicState().players.find((p) => p.id === bettor)!.revealedRoleId).toBeUndefined();
    engine.adminKillPlayer(bettor);
    expect(engine.getPublicState().parieurOneBetAway).toBe(false);
  });

  it("does not announce anything from the start when a single bet is enough", () => {
    const { engine } = boot({ PARIEUR: 1, LOUP_GAROU: 1 }, { parieurBetsToWin: 1 });
    expect(engine.getPublicState().parieurOneBetAway).toBe(false);
  });

  it("ends the game at dawn and wins alone (the Alien, also solo, doesn't win with him)", () => {
    const { engine, bettor, wolf, holders, v } = oneAway({ ALIEN: 1 });
    day(engine);
    night(engine, bettor, v[1]!, wolf, v[1]!);
    expect(engine.getPhase()).toBe("ENDED");
    expect(engine.getPublicState().winner).toBe("PARIEUR");
    expect(engine.getEndGameStats()).toMatchObject({ winner: "PARIEUR", parieurWinnerId: bettor });
    const team = (id: string) => engine.getFinalPlayerSummaries().find((s) => s.playerId === id)!.team;
    expect(team(bettor)).toBe("PARIEUR");
    expect(team(holders("ALIEN")[0]!)).toBe("SOLO");
    expect(engine.consumeParieurNotice()).toMatchObject({ correct: true, won: 2 });
    expect(engine.getPublicState().parieurOneBetAway).toBe(false);
  });

  it("does not win if he dies that same night, even with the right bet", () => {
    const { engine, bettor, wolf, holders, v } = oneAway({ SORCIERE: 1 });
    engine.consumeParieurNotice();
    day(engine);
    engine.submitNightAction(holders("SORCIERE")[0]!, "POISON", bettor);
    night(engine, bettor, v[1]!, wolf, v[1]!);
    expect(player(engine, bettor).isAlive).toBe(false);
    expect(engine.getPublicState().winner).toBeNull();
    expect(engine.consumeParieurNotice()).toBeNull();
  });

  it("waits for the Chasseur's shot: shot before dawn, he does not win; spared, he does", () => {
    for (const shot of [true, false]) {
      const { engine, bettor, wolf, holders, v } = oneAway({ CHASSEUR: 1 });
      engine.consumeParieurNotice();
      day(engine);
      const chasseur = holders("CHASSEUR")[0]!;
      night(engine, bettor, chasseur, wolf, chasseur);
      expect(engine.getPhase()).toBe("NIGHT"); // blocked on the shot
      expect(engine.consumeParieurNotice()).toBeNull(); // nothing told yet
      engine.submitChasseurShot(chasseur, shot ? bettor : v[1]!);
      expect(engine.getPublicState().winner).toBe(shot ? null : "PARIEUR");
      if (shot) expect(engine.consumeParieurNotice()).toBeNull();
    }
  });

  it("wins ahead of the wolves when both would win at the same dawn", () => {
    // 5 players: Parieur, 1 wolf, 3 villagers. Night 1 kills one, the vote another, night 2 makes parity.
    const g = boot({ PARIEUR: 1, LOUP_GAROU: 1 }, {}, 6);
    const v = g.holders("VILLAGEOIS");
    night(g.engine, g.bettor, v[0]!, g.wolf, v[0]!);
    day(g.engine, v[1]!);
    night(g.engine, g.bettor, v[2]!, g.wolf, v[2]!); // left: Parieur, wolf, Chef => wolf parity
    expect(g.engine.getPublicState().winner).toBe("PARIEUR");
  });

  it("wins alone even when he is in love (mixed couple)", () => {
    const g = boot({ PARIEUR: 1, LOUP_GAROU: 1, CUPIDON: 1 });
    const v = g.holders("VILLAGEOIS");
    g.engine.submitNightAction(g.holders("CUPIDON")[0]!, "LINK_LOVERS", g.bettor, undefined, v[2]!);
    night(g.engine, g.bettor, v[0]!, g.wolf, v[0]!);
    day(g.engine);
    night(g.engine, g.bettor, v[1]!, g.wolf, v[1]!);
    expect(g.engine.getPublicState().winner).toBe("PARIEUR");
    const team = (id: string) => g.engine.getFinalPlayerSummaries().find((s) => s.playerId === id)!.team;
    expect(team(g.bettor)).toBe("PARIEUR");
    expect(team(v[2]!)).toBe("AMOUREUX"); // not a winner
  });
});

describe("Parieur — and the other victories", () => {
  it("never blocks nor tips the village/wolves count, and doesn't win by surviving", () => {
    const g = boot({ PARIEUR: 1, LOUP_GAROU: 1 }, {}, 5);
    night(g.engine, g.bettor, null, g.wolf, null);
    g.engine.adminKillPlayer(g.wolf);
    expect(g.engine.getPublicState().winner).toBe("VILLAGE");
    expect(g.engine.getFinalPlayerSummaries().find((s) => s.playerId === g.bettor)!.team).toBe("SOLO");

    const h = boot({ PARIEUR: 1, LOUP_GAROU: 1 }, {}, 5);
    const v = h.holders("VILLAGEOIS");
    h.engine.adminKillPlayer(v[0]!);
    expect(h.engine.getPublicState().winner).toBeNull(); // wolf + Parieur + 2 villagers
    h.engine.adminKillPlayer(v[1]!);
    expect(h.engine.getPublicState().winner).toBe("LOUPS"); // wolf vs 1 villager: parity, Parieur ignored
  });

  it("an Héritier who inherits the role starts from zero, and can win with it", () => {
    const g = boot({ PARIEUR: 1, LOUP_GAROU: 1, HERITIER: 1 }, {}, 10);
    const heir = g.holders("HERITIER")[0]!;
    const v = g.holders("VILLAGEOIS");
    g.engine.submitNightAction(heir, "CHOOSE_MODEL", g.bettor);
    night(g.engine, g.bettor, v[0]!, g.wolf, v[0]!);
    day(g.engine, g.bettor);
    expect(bets(g.engine, heir)).toEqual({ won: 0, needed: 2 });
    expect(g.engine.getPublicState().parieurOneBetAway).toBe(false);
    expect(promptFor(g.engine, heir)!.actionType).toBe("PLACE_BET");
    night(g.engine, heir, v[1]!, g.wolf, v[1]!);
    day(g.engine);
    night(g.engine, heir, v[2]!, g.wolf, v[2]!);
    expect(g.engine.getEndGameStats()).toMatchObject({ winner: "PARIEUR", parieurWinnerId: heir });
  });
});

describe("Parieur — sequential nights and saved games", () => {
  it("has his own step before the wolves, and a timeout there is no bet", () => {
    const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1 }, { nightMode: "SEQUENTIAL" });
    const a = holders("VILLAGEOIS")[0]!;
    expect(engine.getCurrentNightStepRoleIds()).toEqual(["PARIEUR"]);
    engine.forceAdvanceNightStep();
    expect(engine.getCurrentNightStepRoleIds()).toEqual(["LOUP_GAROU"]);
    engine.submitNightAction(wolf, "KILL_VOTE", a);
    engine.advanceNightStepIfComplete();
    expect(engine.getPhase()).toBe("MORNING");
    expect(bets(engine, bettor)!.won).toBe(0);
  });

  it("keeps score, last bet and pending notice across a save, and loads games saved before the role existed", () => {
    const { engine, bettor, wolf, holders } = boot({ PARIEUR: 1, LOUP_GAROU: 1 });
    const a = holders("VILLAGEOIS")[0]!;
    engine.submitNightAction(wolf, "KILL_VOTE", a);
    night(engine, bettor, a, wolf, null);
    const saved = JSON.parse(JSON.stringify(engine.serialize()));
    const back = GameEngine.deserialize(saved);
    expect(bets(back, bettor)).toEqual({ won: 1, needed: 2 });
    expect(back.consumeParieurNotice()).toMatchObject({ correct: true });

    const old = JSON.parse(JSON.stringify(engine.serialize()));
    delete old.pendingParieurNotice;
    delete old.config.parieurBetsToWin;
    for (const [, p] of old.players) {
      delete p.parieurWins;
      delete p.parieurLastBet;
    }
    const restored = GameEngine.deserialize(old);
    expect(restored.consumeParieurNotice()).toBeNull();
    expect(bets(restored, bettor)).toEqual({ won: 0, needed: 2 });
  });
});
