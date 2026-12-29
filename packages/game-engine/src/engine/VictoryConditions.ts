import type { Team } from "@loupgarou/shared";
import type { EngineContext, InternalPlayer } from "../internalTypes";
import { ROLE_METADATA } from "@loupgarou/shared";
import { getLoverIds, isMixedCoupleAlive } from "./Lovers";
import { winningParieur } from "./Parieur";

/**
 * A victory condition inspects the current state and returns a winning
 * team, or null if the game continues. Conditions are evaluated in order;
 * the first non-null result wins. Add new conditions to `VICTORY_CONDITIONS`
 * below without touching GameEngine.
 */
export type VictoryCondition = (ctx: EngineContext) => Team | null;

function isWolfRole(p: InternalPlayer): boolean {
  return p.roleId === "LOUP_GAROU" || p.roleId === "LOUP_BLANC" || p.roleId === "LOUP_VERT";
}

/**
 * Solo roles — the Alien (who never wins, see roles/alien.ts) and, since 29
 * déc. 2026, the Parieur (who only wins through his bets) — never count
 * toward either side's total here, so their presence can't accidentally
 * tip a wolf-parity check or an "all wolves dead" check one way or the
 * other.
 */
function isSolo(p: InternalPlayer): boolean {
  return ROLE_METADATA[p.roleId].team === "SOLO";
}

const villageEliminatesAllWolves: VictoryCondition = (ctx) => {
  const aliveWolves = ctx.getAlivePlayers().filter(isWolfRole);
  const aliveNonSolo = ctx.getAlivePlayers().filter((p) => !isSolo(p));
  if (aliveNonSolo.length > 0 && aliveWolves.length === 0) return "VILLAGE";
  return null;
};

const wolvesReachParity: VictoryCondition = (ctx) => {
  const aliveNonSolo = ctx.getAlivePlayers().filter((p) => !isSolo(p));
  const aliveWolves = aliveNonSolo.filter(isWolfRole);
  const aliveVillage = aliveNonSolo.length - aliveWolves.length;
  if (aliveWolves.length > 0 && aliveWolves.length >= aliveVillage) return "LOUPS";
  return null;
};

export const VICTORY_CONDITIONS: VictoryCondition[] = [villageEliminatesAllWolves, wolvesReachParity];

export function checkVictory(ctx: EngineContext): Team | null {
  // 29 déc. 2026 — the Parieur has won enough bets and is alive: he wins
  // alone, ahead of anything else reached at the same dawn (his last bet is
  // settled during night resolution, so this is always first seen there).
  if (winningParieur(ctx.state)) return "PARIEUR";
  // 14 déc. 2026 — a MIXED couple (Cupidon's lovers from different teams,
  // see engine/Lovers.ts) plays for itself: while it's alive, neither the
  // village nor the wolves can win; it wins once the two lovers are the
  // last players alive. A same-team couple changes nothing here.
  if (isMixedCoupleAlive(ctx)) {
    const loverIds = getLoverIds(ctx.state)!;
    const alive = ctx.getAlivePlayers();
    return alive.every((p) => loverIds.includes(p.id)) ? "AMOUREUX" : null;
  }
  for (const condition of VICTORY_CONDITIONS) {
    const winner = condition(ctx);
    if (winner) return winner;
  }
  return null;
}

/**
 * True once only solo players (Alien, Parieur) are left alive — Village
 * and Loups are both fully eliminated, and neither solo role wins just by
 * surviving (see isSolo above). GameEngine checks this alongside
 * checkVictory() so a game can't get stuck open forever in this edge case;
 * it ends the game with no winner instead.
 */
export function isSoloStalemate(ctx: EngineContext): boolean {
  const alive = ctx.getAlivePlayers();
  return alive.length > 0 && alive.every(isSolo);
}
