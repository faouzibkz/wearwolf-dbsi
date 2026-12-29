import type { Team } from "@loupgarou/shared";
import { ROLE_METADATA } from "@loupgarou/shared";
import type { EngineContext, GameInternalState, InternalPlayer } from "../internalTypes";

/**
 * 14 déc. 2026 — Cupidon's couple. Everything that depends on "who is in
 * love with whom" lives here so DeathQueue, VictoryConditions and
 * GameEngine all read one definition:
 *
 *  - The couple is formed once, on night 1 (roles/cupidon.ts), and never
 *    changes afterwards.
 *  - If one lover dies (any cause), the other dies of grief right after
 *    (DeathQueue.processDeaths queues it).
 *  - A couple is MIXED when the two lovers' CURRENT teams differ (wolf +
 *    villager, villager + Alien...). That is re-computed every time it's
 *    asked, never cached: a Mowgli lover whose father dies, or a Loup vert
 *    steal, can turn a same-team couple into a mixed one (or back).
 *  - While a mixed couple is alive, neither the village nor the wolves can
 *    win; the couple wins ("AMOUREUX") once they are the last two alive.
 *    A same-team couple changes nothing: they simply win with their team.
 */

export function getLoverIds(state: GameInternalState): [string, string] | null {
  return state.lovers?.loverIds ?? null;
}

export function getPartnerId(state: GameInternalState, playerId: string): string | null {
  const ids = getLoverIds(state);
  if (!ids) return null;
  if (ids[0] === playerId) return ids[1];
  if (ids[1] === playerId) return ids[0];
  return null;
}

function teamOf(p: InternalPlayer): Team {
  return ROLE_METADATA[p.roleId].team;
}

/** True when both lovers exist and their current teams differ (alive or not). */
export function isMixedCouple(state: GameInternalState): boolean {
  const ids = getLoverIds(state);
  if (!ids) return false;
  const a = state.players.get(ids[0]);
  const b = state.players.get(ids[1]);
  if (!a || !b) return false;
  return teamOf(a) !== teamOf(b);
}

/** True while a mixed couple is still alive (both lovers — one can't outlive the other). */
export function isMixedCoupleAlive(ctx: EngineContext): boolean {
  const ids = getLoverIds(ctx.state);
  if (!ids || !isMixedCouple(ctx.state)) return false;
  return ids.every((id) => ctx.state.players.get(id)?.isAlive === true);
}

/** The team a player is counted in for end-of-game results: "AMOUREUX" for both members of a mixed couple. */
export function finalTeamOf(state: GameInternalState, p: InternalPlayer): Team {
  // 29 déc. 2026 — a winning Parieur wins strictly alone: not with a lover,
  // and not with the Alien, who shares his "SOLO" role team.
  if (state.winner === "PARIEUR" && p.isAlive && p.roleId === "PARIEUR") return "PARIEUR";
  if (isMixedCouple(state) && getLoverIds(state)!.includes(p.id)) return "AMOUREUX";
  return teamOf(p);
}

/**
 * Forms the couple. Validates everything a client could get wrong, so a
 * bad payload can never create a half-formed or self-paired couple.
 */
export function linkLovers(ctx: EngineContext, cupidonId: string, firstId: string, secondId: string): void {
  if (ctx.state.lovers) throw new Error("Le couple est déjà formé.");
  if (!firstId || !secondId) throw new Error("Choisissez deux joueurs.");
  if (firstId === secondId) throw new Error("Choisissez deux joueurs différents.");
  const first = ctx.state.players.get(firstId);
  const second = ctx.state.players.get(secondId);
  if (!first || !second) throw new Error("Joueur inconnu.");
  if (!first.isAlive || !second.isAlive) throw new Error("Les amoureux doivent être vivants.");
  ctx.state.lovers = { cupidonId, loverIds: [firstId, secondId] };
  ctx.state.pendingLoversLinkedNotice = true;
  ctx.log(`Cupidon a uni ${first.nickname} et ${second.nickname} par l'amour.`);
}
