import { ROLE_METADATA, type RoleId } from "@loupgarou/shared";
import type { EngineContext, GameInternalState, InternalPlayer } from "../internalTypes";

/**
 * 14 déc. 2026 — L'Héritier (see roles/heritier.ts for the night-1 pick).
 *
 * When his model dies, the Héritier secretly takes the model's CURRENT
 * role, with that role's state exactly as the model left it (potions
 * already used stay used, the Alien's remaining chances, Mowgli's father,
 * the Prêtre's shot...). Not inherited: the Chef title, the love link, a
 * Loup vert's stolen powers (he becomes a fresh Loup vert), and the
 * Parieur's won bets (he starts from zero).
 *
 * He only acts with the new role from his NEXT turn: an inheritance can
 * happen mid-night (Prêtre / Alien kills) or mid-day (vote, Barbie), and he
 * must not suddenly join tonight's wolf vote, see tonight's wolf room, or
 * use a day power the same day. See isInheritanceFresh().
 */

/**
 * True while this player inherited during the CURRENT night (phase NIGHT)
 * or the CURRENT day (any other phase). Used to keep him out of night
 * prompts/submissions, the wolf room, the Loup vert side channels, and the
 * day powers (Barbie, Alien nightfall) until his next turn.
 */
export function isInheritanceFresh(state: GameInternalState, player: InternalPlayer): boolean {
  const at = player.heritierInheritedAt;
  if (!at) return false;
  if (state.phase === "NIGHT") return at.phase === "NIGHT" && at.number === state.nightNumber;
  return at.phase === "DAY" && at.number === state.dayNumber;
}

/** Night-1 pick (or the random fallback). Validates and records the model. */
export function setModel(ctx: EngineContext, heir: InternalPlayer, modelId: string): void {
  if (heir.heritierModelId) throw new Error("Vous avez déjà choisi votre modèle.");
  if (modelId === heir.id) throw new Error("Vous ne pouvez pas être votre propre modèle.");
  const model = ctx.state.players.get(modelId);
  if (!model || !model.isAlive) throw new Error("Ce joueur ne peut pas être choisi.");
  heir.heritierModelId = model.id;
  ctx.log(`${heir.nickname} (Héritier) a choisi ${model.nickname} comme modèle.`);
}

/**
 * Called by DeathQueue.processDeaths right after `dead` has died.
 * `pendingIds` holds everyone still waiting to die in the SAME batch: an
 * Héritier among them dies at the same time as his model and inherits
 * nothing (this includes dying of grief right after, since the grief
 * death is queued before this runs).
 */
export function handleModelDeath(ctx: EngineContext, dead: InternalPlayer, pendingIds: Set<string>): void {
  for (const heir of ctx.state.players.values()) {
    if (!heir.isAlive || heir.roleId !== "HERITIER" || heir.heritierModelId !== dead.id) continue;
    if (pendingIds.has(heir.id)) {
      ctx.log(`${heir.nickname} (Héritier) meurt en même temps que son modèle ${dead.nickname} — il n'hérite de rien.`);
      continue;
    }
    inherit(ctx, heir, dead);
  }
}

function inherit(ctx: EngineContext, heir: InternalPlayer, model: InternalPlayer): void {
  // The model was himself an Héritier who had NOT inherited yet: our heir
  // becomes the Héritier of that same model instead — unless that would be
  // himself, nobody, or someone already dead, in which case he's a plain
  // villager. (An Héritier who HAD inherited no longer holds HERITIER: his
  // current role is simply inherited below, like any other.)
  if (model.roleId === "HERITIER") {
    const nextId = model.heritierModelId;
    const next = nextId ? ctx.state.players.get(nextId) : undefined;
    if (next && next.id !== heir.id && next.isAlive) {
      heir.heritierModelId = next.id;
      ctx.log(`${heir.nickname} (Héritier) : son modèle ${model.nickname} n'avait encore rien hérité — il hérite désormais de ${next.nickname}.`);
      ctx.state.pendingHeritierNotices.push({
        heirId: heir.id,
        modelNickname: model.nickname,
        newRoleId: null,
        newModelNickname: next.nickname,
      });
      return;
    }
    becomeRole(ctx, heir, model, "VILLAGEOIS");
    return;
  }
  // Cupidon's power is spent after night 1: there is nothing left to inherit.
  becomeRole(ctx, heir, model, model.roleId === "CUPIDON" ? "VILLAGEOIS" : model.roleId);
}

function becomeRole(ctx: EngineContext, heir: InternalPlayer, model: InternalPlayer, roleId: RoleId): void {
  heir.roleId = roleId;
  heir.wasHeritier = true;
  heir.heritierInheritedAt =
    ctx.state.phase === "NIGHT"
      ? { phase: "NIGHT", number: ctx.state.nightNumber }
      : { phase: "DAY", number: ctx.state.dayNumber };

  // The role's state, exactly as the model left it.
  heir.sorciereHealUsed = model.sorciereHealUsed;
  heir.sorcierePoisonUsed = model.sorcierePoisonUsed;
  heir.salvateurLastProtectedId = model.salvateurLastProtectedId;
  heir.mowgliFatherId = model.mowgliFatherId; // same (secret) father as the original Mowgli
  heir.mowgliTransformed = model.mowgliTransformed;
  heir.voyanteInspectionCounts = { ...model.voyanteInspectionCounts };
  heir.barbiePowerUsed = model.barbiePowerUsed;
  heir.alienVillageChancesLeft = model.alienVillageChancesLeft;
  heir.alienWolfChancesLeft = model.alienWolfChancesLeft;
  heir.alienLastGuessResult = null;
  heir.pretreShotUsed = model.pretreShotUsed;
  // The Parieur's won bets are personal: his heir starts again from zero.
  heir.parieurWins = 0;
  heir.parieurLastBet = null;
  // A Loup vert's stolen powers are NOT inherited: a fresh Loup vert.
  heir.loupVertLastGuessNight = null;
  heir.loupVertHasChasseurPower = false;
  heir.loupVertStolenPowerRoleId = null;
  heir.loupVertStolenPowerSourcePlayerId = null;
  heir.loupVertStolenPowerGrantedNight = null;
  heir.loupVertStolenPowerUsedTonight = false;

  ctx.log(`${heir.nickname} (Héritier) hérite du rôle de ${model.nickname} : ${ROLE_METADATA[roleId].displayName}.`);
  ctx.state.pendingHeritierNotices.push({
    heirId: heir.id,
    modelNickname: model.nickname,
    newRoleId: roleId,
    newModelNickname: null,
  });
}
