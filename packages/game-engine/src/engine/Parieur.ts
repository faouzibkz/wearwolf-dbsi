import { parieurBetsNeeded } from "@loupgarou/shared";
import type { EngineContext, GameInternalState, InternalPlayer } from "../internalTypes";

/**
 * 29 déc. 2026 — Le Parieur (see roles/parieur.ts for the nightly bet).
 *
 * A solo player: each night he bets on who the wolves will attack. What
 * counts is the wolves' TARGET, not the death: a target saved by the
 * Salvateur or the Sorcière is still a won bet. Won bets add up (they need
 * not be consecutive); once he has enough and is alive at dawn, the game
 * ends and he wins alone (team "PARIEUR"), ahead of any other victory
 * reached at that same dawn.
 *
 * There is at most one Parieur per game (enforced at start). An Héritier
 * can become the next one only once the first is dead, so "the living
 * Parieur" is always unambiguous.
 */

export function betsNeeded(state: GameInternalState): number {
  return parieurBetsNeeded(state.config.parieurBetsToWin, state.players.size);
}

export function livingParieur(state: GameInternalState): InternalPlayer | null {
  return [...state.players.values()].find((p) => p.isAlive && p.roleId === "PARIEUR") ?? null;
}

/** The Parieur who has won enough bets and is still alive, or null. */
export function winningParieur(state: GameInternalState): InternalPlayer | null {
  const p = livingParieur(state);
  return p && p.parieurWins >= betsNeeded(state) ? p : null;
}

/** Nobody can be bet on two nights in a row: the player he bet on LAST night, if any. */
export function lastNightBetId(state: GameInternalState, player: InternalPlayer): string | null {
  const last = player.parieurLastBet;
  return last && last.night === state.nightNumber - 1 ? last.targetId : null;
}

/** Validates and records tonight's bet. */
export function placeBet(ctx: EngineContext, player: InternalPlayer, targetId: string): void {
  if (targetId === player.id) throw new Error("Vous ne pouvez pas parier sur vous-même.");
  const target = ctx.state.players.get(targetId);
  if (!target || !target.isAlive) throw new Error("Ce joueur ne peut pas être choisi.");
  if (targetId === lastNightBetId(ctx.state, player)) {
    throw new Error("Vous ne pouvez pas parier sur le même joueur deux nuits de suite.");
  }
  ctx.state.nightScratch!.parieurBet = { playerId: player.id, targetId };
}

/**
 * Settles tonight's bet, once the wolves' target is final and the night's
 * deaths are known. A Parieur who died tonight gets nothing. The private
 * result is only queued here: the server delivers it at dawn (see
 * GameEngine.consumeParieurNotice).
 */
export function settleBet(ctx: EngineContext, wolfTargetId: string | null): void {
  const bet = ctx.state.nightScratch?.parieurBet;
  if (!bet) return;
  const player = ctx.state.players.get(bet.playerId);
  const target = ctx.state.players.get(bet.targetId);
  if (!player || !target) return;

  const correct = wolfTargetId !== null && wolfTargetId === bet.targetId;
  ctx.recordEvent({
    type: "PARIEUR_BET",
    night: ctx.state.nightNumber,
    actorId: player.id,
    targetId: target.id,
    correct,
  });
  if (!player.isAlive || player.roleId !== "PARIEUR") return;

  player.parieurLastBet = { night: ctx.state.nightNumber, targetId: target.id };
  if (correct) player.parieurWins += 1;
  const needed = betsNeeded(ctx.state);
  ctx.log(
    `${player.nickname} (Parieur) a parié sur ${target.nickname} — pari ${correct ? "gagné" : "perdu"} ` +
      `(${player.parieurWins}/${needed}).`,
  );
  ctx.state.pendingParieurNotice = {
    playerId: player.id,
    targetNickname: target.nickname,
    correct,
    won: player.parieurWins,
    needed,
  };
}
