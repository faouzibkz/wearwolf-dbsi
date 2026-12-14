import { ROLE_METADATA, type RoleId } from "@loupgarou/shared";

/**
 * 14 déc. 2026 — how a dead player's role is announced. An Héritier who had
 * inherited is revealed as « Héritier (devenu X) », X being the role he held
 * when he died; everyone else just shows their role's name.
 */
export function revealedRoleLabel(roleId: RoleId, wasHeritier?: boolean): string {
  const name = ROLE_METADATA[roleId].displayName;
  return wasHeritier ? `Héritier (devenu ${name})` : name;
}
