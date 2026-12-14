import type { RoleId } from "@loupgarou/shared";
import { describe, expect, it } from "vitest";
import { GameEngine } from "../engine/GameEngine";
import { castDayVotesInOrder, seededRng } from "./helpers";

/** 14 déc. 2026 — L'Héritier, through the public GameEngine API only. */
function boot(roleCounts: Partial<Record<RoleId, number>>, seed = 7, n = 8) {
  const names = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"].slice(0, n);
  const engine = GameEngine.createGame({ roleCounts, chefVoteBonusThreshold: 99 }, seededRng(seed));
  const ids: string[] = [];
  for (const name of names) ids.push(engine.addPlayer(name).id);
  engine.startGame();
  // The Chef is always a plain villager here, so that Chef succession never
  // gets in the way of what a test is actually about.
  const chefId = engine.getAdminRoles().find((r) => r.roleId === "VILLAGEOIS")!.playerId;
  electChef(engine, ids, chefId);
  engine.endDay1Discussion();
  const roleOf = (id: string) => engine.getPlayers().find((p) => p.id === id)!.roleId;
  /** Living holders of a role, never the Chef (keeps Chef succession out of the way). */
  const holder = (roleId: RoleId) =>
    engine.getAdminRoles().filter((r) => r.roleId === roleId && r.playerId !== chefId).map((r) => r.playerId);
  return { engine, ids, chefId, roleOf, holder };
}

function electChef(engine: GameEngine, ids: string[], chefId: string) {
  engine.volunteerForChef(chefId);
  engine.forceStartChefDebate();
  engine.advanceChefSpeaker();
  for (const id of ids) if (id !== chefId) engine.castChefVote(id, chefId);
  engine.tallyChefVoteAndProceed();
  engine.proceedFromChefRevealToDiscussion();
}

const alive = (engine: GameEngine, id: string) => engine.getPlayers().find((p) => p.id === id)!.isAlive;

/** MORNING -> a day where everyone else votes `targetId` out -> DAY_VOTE_RESULT. */
function voteOut(engine: GameEngine, targetId: string) {
  engine.proceedFromMorningToDay();
  engine.endDayDiscussion();
  const votes: Record<string, string> = {};
  for (const p of engine.getPlayers()) if (p.isAlive && p.id !== targetId) votes[p.id] = targetId;
  castDayVotesInOrder(engine, votes);
}

describe("Héritier — choosing a model", () => {
  it("is prompted on night 1 with everyone alive but himself; the model stays his secret", () => {
    const { engine, holder } = boot({ HERITIER: 1, LOUP_GAROU: 1 });
    const heir = holder("HERITIER")[0]!;
    const prompt = engine.getNightPrompts().find((p) => p.player.id === heir)!;
    expect(prompt.request.actionType).toBe("CHOOSE_MODEL");
    expect(prompt.request.eligibleTargetIds).not.toContain(heir);
    expect(prompt.request.eligibleTargetIds).toHaveLength(7);

    const model = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", model);
    expect(engine.getPrivateRoleExtras(heir).heritierModel?.id).toBe(model);
    expect(engine.getPrivateRoleExtras(model)).toEqual({}); // the model is never told
    expect(engine.getAdminRoles().find((r) => r.playerId === heir)!.heritierModelId).toBe(model);
    expect(engine.getNightPrompts().some((p) => p.player.id === heir)).toBe(false);
  });

  it("rejects himself or a missing player, and a second pick", () => {
    const { engine, holder } = boot({ HERITIER: 1, LOUP_GAROU: 1 });
    const heir = holder("HERITIER")[0]!;
    expect(() => engine.submitNightAction(heir, "CHOOSE_MODEL", heir)).toThrow();
    expect(() => engine.submitNightAction(heir, "CHOOSE_MODEL", "nobody")).toThrow();
    expect(engine.getPrivateRoleExtras(heir).heritierModel).toBeUndefined();
    engine.submitNightAction(heir, "CHOOSE_MODEL", holder("VILLAGEOIS")[0]!);
    expect(() => engine.submitNightAction(heir, "CHOOSE_MODEL", holder("VILLAGEOIS")[1]!)).toThrow();
  });

  it("gets a random model (never himself) if he doesn't choose in time", () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const { engine, holder } = boot({ HERITIER: 1, LOUP_GAROU: 1 }, seed);
      const heir = holder("HERITIER")[0];
      engine.resolveNightAndProceed();
      const model = engine.getAdminRoles().find((r) => r.playerId === heir)!.heritierModelId;
      expect(model).toBeTruthy();
      expect(model).not.toBe(heir);
    }
  });

  it("is not prompted after night 1", () => {
    const { engine, holder } = boot({ HERITIER: 1, LOUP_GAROU: 1 });
    const [v1, v2] = holder("VILLAGEOIS");
    engine.resolveNightAndProceed(); // random model
    voteOut(engine, v2 === engine.getAdminRoles().find((r) => r.roleId === "HERITIER")!.heritierModelId ? v1! : v2!);
    engine.proceedFromDayVoteResultToNight();
    expect(engine.getNightPrompts().some((p) => p.request.actionType === "CHOOSE_MODEL")).toBe(false);
  });
});

describe("Héritier — inheriting", () => {
  it("takes the model's role when the model is voted out, is told privately once, and the village sees nothing", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, VOYANTE: 1 });
    const heir = holder("HERITIER")[0]!;
    const voyante = holder("VOYANTE")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", voyante);
    engine.resolveNightAndProceed();
    voteOut(engine, voyante);

    expect(roleOf(heir)).toBe("VOYANTE");
    expect(engine.getPublicState().players.find((p) => p.id === heir)!.revealedRoleId).toBeUndefined();
    const notices = engine.consumeHeritierNotices();
    expect(notices).toEqual([
      { heirId: heir, modelNickname: expect.any(String), newRoleId: "VOYANTE", newModelNickname: null },
    ]);
    expect(engine.consumeHeritierNotices()).toEqual([]);
    expect(engine.getPrivateRoleExtras(heir).heritierModel).toBeUndefined(); // no longer an heir
    const admin = engine.getAdminRoles().find((r) => r.playerId === heir)!;
    expect(admin.wasHeritier).toBe(true);
    expect(admin.heritierModelId).toBe(voyante);

    // Next night he IS the Voyante.
    engine.proceedFromDayVoteResultToNight();
    const prompt = engine.getNightPrompts().find((p) => p.player.id === heir)!;
    expect(prompt.request.actionType).toBe("INSPECT");
  });

  it("keeps the role's state: the Sorcière's used potion stays used", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, SORCIERE: 1 });
    const heir = holder("HERITIER")[0]!;
    const sorciere = holder("SORCIERE")[0]!;
    const wolf = holder("LOUP_GAROU")[0]!;
    const victim = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", sorciere);
    engine.submitNightAction(wolf, "KILL_VOTE", victim);
    engine.submitNightAction(sorciere, "HEAL");
    engine.resolveNightAndProceed();
    expect(alive(engine, victim)).toBe(true);
    voteOut(engine, sorciere);
    expect(roleOf(heir)).toBe("SORCIERE");

    engine.proceedFromDayVoteResultToNight();
    engine.submitNightAction(wolf, "KILL_VOTE", victim);
    const prompt = engine.getNightPrompts().find((p) => p.player.id === heir)!;
    expect(prompt.request.context).toMatchObject({ canHeal: false, canPoison: true });
  });

  it("inherits nothing if he dies in the same batch as his model", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, SORCIERE: 1 });
    const heir = holder("HERITIER")[0]!;
    const wolf = holder("LOUP_GAROU")[0]!;
    const sorciere = holder("SORCIERE")[0]!;
    const model = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", model);
    engine.submitNightAction(wolf, "KILL_VOTE", model);
    engine.submitNightAction(sorciere, "POISON", heir);
    engine.resolveNightAndProceed();
    expect(alive(engine, model)).toBe(false);
    expect(alive(engine, heir)).toBe(false);
    expect(roleOf(heir)).toBe("HERITIER");
    expect(engine.consumeHeritierNotices()).toEqual([]);
  });

  it("inherits nothing if he dies of grief with his model (Cupidon linked them)", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, CUPIDON: 1 });
    const heir = holder("HERITIER")[0]!;
    const cupidon = holder("CUPIDON")[0]!;
    const model = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", model);
    engine.submitNightAction(cupidon, "LINK_LOVERS", heir, undefined, model);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(model);
    expect(alive(engine, heir)).toBe(false);
    expect(roleOf(heir)).toBe("HERITIER");
  });

  it("the love link is not inherited", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, CUPIDON: 1 });
    const heir = holder("HERITIER")[0]!;
    const cupidon = holder("CUPIDON")[0]!;
    const [model, partner] = holder("VILLAGEOIS");
    engine.submitNightAction(heir, "CHOOSE_MODEL", model!);
    engine.submitNightAction(cupidon, "LINK_LOVERS", model!, undefined, partner!);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(model!); // partner dies of grief, heir inherits VILLAGEOIS
    expect(alive(engine, partner!)).toBe(false);
    expect(roleOf(heir)).toBe("VILLAGEOIS");
    expect(engine.getPrivateRoleExtras(heir).lover).toBeUndefined();
  });

  it("Chasseur chain: the heir inherits the gun, gets shot by the dying Chasseur, and shoots in turn", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, CHASSEUR: 1 });
    const heir = holder("HERITIER")[0]!;
    const chasseur = holder("CHASSEUR")[0]!;
    const wolf = holder("LOUP_GAROU")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", chasseur);
    engine.resolveNightAndProceed();
    voteOut(engine, chasseur);
    expect(roleOf(heir)).toBe("CHASSEUR");
    expect(engine.getPendingChasseurShooterIds()).toEqual([chasseur]);
    engine.submitChasseurShot(chasseur, heir);
    expect(alive(engine, heir)).toBe(false);
    expect(engine.getPendingChasseurShooterIds()).toEqual([heir]);
    engine.submitChasseurShot(heir, wolf);
    expect(engine.getPhase()).toBe("ENDED");
    expect(engine.getPublicState().winner).toBe("VILLAGE");
    // Revealed as « Héritier (devenu Chasseur) ».
    const pub = engine.getPublicState().players.find((p) => p.id === heir)!;
    expect(pub.revealedRoleId).toBe("CHASSEUR");
    expect(pub.revealedWasHeritier).toBe(true);
    expect(engine.getEndGameStats().heritierIds).toEqual([heir]);
  });

  it("inheriting the last wolf's role keeps the game going (victory is checked after inheritance)", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1 });
    const heir = holder("HERITIER")[0]!;
    const wolf = holder("LOUP_GAROU")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", wolf);
    engine.resolveNightAndProceed();
    voteOut(engine, wolf);
    expect(roleOf(heir)).toBe("LOUP_GAROU");
    expect(engine.getPhase()).toBe("DAY_VOTE_RESULT");
    expect(engine.getPublicState().winner).toBeNull();
    // And the heir's own death is announced as « Héritier (devenu Loup-garou) ».
    engine.adminKillPlayer(heir);
    expect(engine.getPublicState().lastDeaths.find((d) => d.playerId === heir)!.wasHeritier).toBe(true);
    expect(engine.getPublicState().winner).toBe("VILLAGE");
  });

  it("Cupidon as model: he becomes a plain villager", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, CUPIDON: 1 });
    const heir = holder("HERITIER")[0]!;
    const cupidon = holder("CUPIDON")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", cupidon);
    engine.resolveNightAndProceed(); // random couple formed
    const lovers = engine.getLovers()!.loverIds;
    if (lovers.includes(heir)) return; // grief would take him too: covered elsewhere
    engine.adminKillPlayer(cupidon);
    if (!alive(engine, heir)) return;
    expect(roleOf(heir)).toBe("VILLAGEOIS");
    expect(engine.consumeHeritierNotices()[0]!.newRoleId).toBe("VILLAGEOIS");
  });

  it("Mowgli as model: same secret father; the heir turns wolf when that father dies", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, MOWGLI: 1 });
    const heir = holder("HERITIER")[0]!;
    const mowgli = holder("MOWGLI")[0]!;
    const father = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", mowgli);
    engine.submitNightAction(mowgli, "CHOOSE_FATHER", father);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(mowgli);
    expect(roleOf(heir)).toBe("MOWGLI");
    engine.adminKillPlayer(father);
    expect(roleOf(heir)).toBe("LOUP_GAROU");
  });

  it("a Mowgli who had already turned wolf makes the heir a Loup-garou", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, MOWGLI: 1 });
    const heir = holder("HERITIER")[0]!;
    const mowgli = holder("MOWGLI")[0]!;
    const father = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", mowgli);
    engine.submitNightAction(mowgli, "CHOOSE_FATHER", father);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(father);
    expect(roleOf(mowgli)).toBe("LOUP_GAROU");
    engine.adminKillPlayer(mowgli);
    expect(roleOf(heir)).toBe("LOUP_GAROU");
  });

  it("Alien as model: the remaining chances are kept", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1, ALIEN: 1 });
    const heir = holder("HERITIER")[0]!;
    const alien = holder("ALIEN")[0]!;
    const villager = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", alien);
    engine.submitNightAction(alien, "ALIEN_GUESS", villager, "VOYANTE"); // wrong: costs a village chance
    expect(engine.getPrivateRoleExtras(alien).alienChances).toEqual({ village: 1, wolf: 1 });
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(alien);
    expect(roleOf(heir)).toBe("ALIEN");
    expect(engine.getPrivateRoleExtras(heir).alienChances).toEqual({ village: 1, wolf: 1 });
  });

  it("the Chef title is not inherited", () => {
    const { engine, holder, chefId, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 1 });
    const heir = holder("HERITIER")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", chefId);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(chefId);
    expect(roleOf(heir)).toBe(engine.getAdminRoles().find((r) => r.playerId === chefId)!.roleId);
    expect(engine.getPlayers().find((p) => p.id === heir)!.isChef).toBe(false);
    expect(engine.getPendingChefSuccessionDeadChefId()).toBe(chefId);
  });
});

describe("Héritier — an inheritance in the middle of the night", () => {
  it("a wolf model shot by the Prêtre: the heir only joins the pack from the next night", () => {
    let found = false;
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const { engine, holder, roleOf } = boot({ HERITIER: 1, LOUP_GAROU: 2, PRETRE: 1 }, seed);
      const heir = holder("HERITIER")[0];
      const pretre = holder("PRETRE")[0];
      const [w1, w2] = holder("LOUP_GAROU");
      if (!heir || !pretre || !w1 || !w2) continue;
      found = true;
      engine.submitNightAction(heir, "CHOOSE_MODEL", w1);
      engine.submitNightAction(pretre, "PRETRE_SHOOT", w1);
      expect(alive(engine, w1)).toBe(false);
      expect(roleOf(heir)).toBe("LOUP_GAROU");

      // Tonight: no prompt, no vote, not in the wolf room.
      expect(engine.getNightPrompts().some((p) => p.player.id === heir)).toBe(false);
      expect(() => engine.submitNightAction(heir, "KILL_VOTE", pretre)).toThrow(/prochaine nuit/);
      expect(engine.getWolfRoomMemberIds()).toEqual([w2]);
      const victim = holder("VILLAGEOIS").find((id) => alive(engine, id))!;
      engine.submitNightAction(w2, "KILL_VOTE", victim);
      engine.resolveNightAndProceed();

      voteOut(engine, holder("VILLAGEOIS").find((id) => alive(engine, id))!);
      if (engine.getPhase() === "ENDED") return;
      engine.proceedFromDayVoteResultToNight();
      // Next night: a full member of the pack.
      expect(engine.getWolfRoomMemberIds().sort()).toEqual([heir, w2].sort());
      expect(engine.getNightPrompts().find((p) => p.player.id === heir)!.request.actionType).toBe("KILL_VOTE");
      break;
    }
    expect(found).toBe(true);
  });

  it("SEQUENTIAL night: a mid-night heir never blocks a step", () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const engine = GameEngine.createGame(
        { roleCounts: { HERITIER: 1, LOUP_GAROU: 2, PRETRE: 1 }, nightMode: "SEQUENTIAL", chefVoteBonusThreshold: 99 },
        seededRng(seed),
      );
      const ids = ["A", "B", "C", "D", "E", "F", "G", "H"].map((n) => engine.addPlayer(n).id);
      engine.startGame();
      electChef(engine, ids, engine.getAdminRoles().find((r) => r.roleId === "VILLAGEOIS")!.playerId);
      engine.endDay1Discussion();
      const byRole = (r: RoleId) => engine.getAdminRoles().filter((x) => x.roleId === r).map((x) => x.playerId);
      const heir = byRole("HERITIER")[0]!;
      const pretre = byRole("PRETRE")[0]!;
      const [w1, w2] = byRole("LOUP_GAROU");
      // Héritier step (priority 4) comes before the Prêtre (12) and the wolves (30).
      expect(engine.getCurrentNightStepRoleIds()).toEqual(["HERITIER"]);
      engine.submitNightAction(heir, "CHOOSE_MODEL", w1!);
      engine.advanceNightStepIfComplete();
      expect(engine.getCurrentNightStepRoleIds()).toEqual(["PRETRE"]);
      engine.submitNightAction(pretre, "PRETRE_SHOOT", w1!);
      engine.advanceNightStepIfComplete();
      expect(engine.getCurrentNightStepRoleIds()).toContain("LOUP_GAROU");
      // Only w2 is owed a wolf vote: once he votes, the step completes.
      const victim = engine.getPlayers().find((p) => p.isAlive && !p.isChef && ![heir, pretre, w2].includes(p.id))!.id;
      engine.submitNightAction(w2!, "KILL_VOTE", victim);
      engine.advanceNightStepIfComplete();
      expect(engine.getPhase()).not.toBe("NIGHT");
      return;
    }
  });
});

describe("Héritier — when the model is an Héritier too", () => {
  it("model had not inherited: becomes the Héritier of that same model, then inherits from him", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 2, LOUP_GAROU: 1, VOYANTE: 1 });
    const [h1, h2] = holder("HERITIER");
    const voyante = holder("VOYANTE")[0]!;
    engine.submitNightAction(h1!, "CHOOSE_MODEL", voyante);
    engine.submitNightAction(h2!, "CHOOSE_MODEL", h1!);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(h1!);
    expect(roleOf(h2!)).toBe("HERITIER");
    expect(engine.getPrivateRoleExtras(h2!).heritierModel?.id).toBe(voyante);
    expect(engine.consumeHeritierNotices()[0]).toMatchObject({ heirId: h2, newRoleId: null });
    engine.adminKillPlayer(voyante);
    expect(roleOf(h2!)).toBe("VOYANTE");
  });

  it("model had not inherited and his model is the heir himself: plain villager", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 2, LOUP_GAROU: 1 });
    const [h1, h2] = holder("HERITIER");
    engine.submitNightAction(h1!, "CHOOSE_MODEL", h2!);
    engine.submitNightAction(h2!, "CHOOSE_MODEL", h1!);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(h1!);
    expect(roleOf(h2!)).toBe("VILLAGEOIS");
  });

  it("model had already inherited: the heir gets that inherited role", () => {
    const { engine, holder, roleOf } = boot({ HERITIER: 2, LOUP_GAROU: 1, VOYANTE: 1 });
    const [h1, h2] = holder("HERITIER");
    const voyante = holder("VOYANTE")[0]!;
    engine.submitNightAction(h1!, "CHOOSE_MODEL", voyante);
    engine.submitNightAction(h2!, "CHOOSE_MODEL", h1!);
    engine.resolveNightAndProceed();
    engine.adminKillPlayer(voyante);
    expect(roleOf(h1!)).toBe("VOYANTE");
    engine.adminKillPlayer(h1!);
    expect(roleOf(h2!)).toBe("VOYANTE");
  });
});

describe("Héritier — persistence", () => {
  it("serialize/deserialize keeps the model; an old save loads with no Héritier data", () => {
    const { engine, holder } = boot({ HERITIER: 1, LOUP_GAROU: 1 });
    const heir = holder("HERITIER")[0]!;
    const model = holder("VILLAGEOIS")[0]!;
    engine.submitNightAction(heir, "CHOOSE_MODEL", model);
    const restored = GameEngine.deserialize(JSON.parse(JSON.stringify(engine.serialize())));
    expect(restored.getPrivateRoleExtras(heir).heritierModel?.id).toBe(model);

    const old = JSON.parse(JSON.stringify(engine.serialize()));
    delete old.pendingHeritierNotices;
    for (const [, p] of old.players) {
      delete p.heritierModelId;
      delete p.wasHeritier;
      delete p.heritierInheritedAt;
    }
    const restoredOld = GameEngine.deserialize(old);
    expect(restoredOld.consumeHeritierNotices()).toEqual([]);
    expect(restoredOld.getPrivateRoleExtras(heir).heritierModel).toBeUndefined();
    restoredOld.resolveNightAndProceed(); // random model picked, no crash
  });
});
