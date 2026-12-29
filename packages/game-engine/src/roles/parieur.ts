import type { RoleModule } from "./Role";
import { betsNeeded, lastNightBetId, placeBet } from "../engine/Parieur";

/**
 * 29 déc. 2026 — Le Parieur. Solo. Every night he may bet on the player
 * the wolves will attack; see engine/Parieur.ts for the scoring and the
 * victory. No bet in time = no bet (never a random one: luck must not win
 * him the game). He acts before the wolves, so in SEQUENTIAL mode their
 * vote can never influence his bet.
 */
export const parieurRole: RoleModule = {
  id: "PARIEUR",
  team: "SOLO",
  nightPriority: 25,

  isActiveOnNight: () => true,

  buildNightPrompt(ctx, player) {
    const excludedId = lastNightBetId(ctx.state, player);
    return {
      actionType: "PLACE_BET",
      eligibleTargetIds: ctx
        .getAlivePlayers()
        .filter((p) => p.id !== player.id && p.id !== excludedId)
        .map((p) => p.id),
      context: { won: player.parieurWins, needed: betsNeeded(ctx.state) },
    };
  },

  applyNightAction(ctx, actor, action) {
    if (action.actionType !== "PLACE_BET") return; // SKIP: no bet tonight
    placeBet(ctx, actor, action.targetId ?? "");
  },
  // The bet is settled by NightResolver.resolveNight, once the wolves' target is final.
};
