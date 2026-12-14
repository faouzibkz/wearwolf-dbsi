import type { RoleModule } from "./Role";
import { setModel } from "../engine/Heritier";
import { shuffle } from "../util/shuffle";

/**
 * 14 déc. 2026 — L'Héritier. Village team. On night 1 only, he secretly
 * picks a model (anyone alive but himself); if he hasn't by the end of the
 * night, resolve() picks one at random. He is a plain villager until the
 * model dies, then takes the model's current role — see engine/Heritier.ts
 * (called from DeathQueue.processDeaths) for the inheritance itself.
 *
 * buildNightPrompt returns null outside night 1 or once a model is set: a
 * Loup vert who steals this role from night 2 on gets nothing out of it.
 */
export const heritierRole: RoleModule = {
  id: "HERITIER",
  team: "VILLAGE",
  nightPriority: 4, // right after Cupidon, before everyone else

  isActiveOnNight(_ctx, nightNumber) {
    return nightNumber === 1;
  },

  buildNightPrompt(ctx, player) {
    if (ctx.state.nightNumber !== 1 || player.heritierModelId) return null;
    const eligible = ctx.getAlivePlayers().filter((p) => p.id !== player.id).map((p) => p.id);
    return { actionType: "CHOOSE_MODEL", eligibleTargetIds: eligible };
  },

  applyNightAction(ctx, actor, action) {
    if (action.actionType !== "CHOOSE_MODEL") return; // SKIP etc.: resolve() picks at random
    if (ctx.state.nightNumber !== 1) throw new Error("L'Héritier ne choisit son modèle que la première nuit.");
    setModel(ctx, actor, action.targetId ?? "");
  },

  resolve(ctx) {
    if (ctx.state.nightNumber !== 1) return;
    for (const heir of ctx.getAliveByRole("HERITIER")) {
      if (heir.heritierModelId) continue;
      const candidates = ctx.getAlivePlayers().filter((p) => p.id !== heir.id);
      const pick = shuffle(candidates, ctx.random)[0];
      if (!pick) continue;
      ctx.log(`${heir.nickname} (Héritier) n'a pas choisi à temps — modèle tiré au hasard.`);
      setModel(ctx, heir, pick.id);
    }
  },
};
