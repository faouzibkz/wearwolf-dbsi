import type { RoleModule } from "./Role";
import { linkLovers } from "../engine/Lovers";
import { shuffle } from "../util/shuffle";

/**
 * 14 déc. 2026 — Cupidon. Village team. On night 1 only, he links two
 * living players as lovers — he may pick himself as one of them, or two
 * other players. If he hasn't chosen by the end of night 1 (timer ran out,
 * or a SEQUENTIAL step was force-skipped), resolve() links a random pair,
 * which may include him. After that he is a plain villager.
 *
 * Everything about the couple itself (grief deaths, mixed-couple victory,
 * the night chat) lives in engine/Lovers.ts, DeathQueue.ts,
 * VictoryConditions.ts and the server's loversRoom.ts — not here.
 *
 * buildNightPrompt returns null outside night 1 or once the couple exists:
 * the Loup vert's stolen-power prompt reuses this function (LoupVert.ts),
 * and he only acts from night 2, so he can never re-link anyone.
 */
export const cupidonRole: RoleModule = {
  id: "CUPIDON",
  team: "VILLAGE",
  nightPriority: 3, // first of the night: the couple exists before anyone else acts

  isActiveOnNight(_ctx, nightNumber) {
    return nightNumber === 1;
  },

  buildNightPrompt(ctx, player) {
    if (ctx.state.nightNumber !== 1 || ctx.state.lovers) return null;
    // Himself included: he may choose to be one of the two lovers.
    const eligible = ctx.getAlivePlayers().map((p) => p.id);
    return { actionType: "LINK_LOVERS", eligibleTargetIds: eligible, context: { cupidonId: player.id } };
  },

  applyNightAction(ctx, actor, action) {
    if (action.actionType !== "LINK_LOVERS") return; // SKIP etc.: resolve() picks at random
    if (ctx.state.nightNumber !== 1) throw new Error("Cupidon n'agit que la première nuit.");
    linkLovers(ctx, actor.id, action.targetId ?? "", action.secondTargetId ?? "");
  },

  resolve(ctx) {
    if (ctx.state.nightNumber !== 1 || ctx.state.lovers) return;
    const cupidon = ctx.getAliveByRole("CUPIDON")[0];
    if (!cupidon) return;
    const alive = ctx.getAlivePlayers();
    if (alive.length < 2) return;
    const [first, second] = shuffle(alive, ctx.random);
    linkLovers(ctx, cupidon.id, first!.id, second!.id);
    ctx.log(`${cupidon.nickname} (Cupidon) n'a pas choisi à temps — couple tiré au hasard.`);
  },
};
