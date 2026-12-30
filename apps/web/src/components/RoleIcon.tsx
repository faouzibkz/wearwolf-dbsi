import type { RoleId } from "@loupgarou/shared";

const ROLE_EMOJI: Record<RoleId, string> = {
  VILLAGEOIS: "🧑‍🌾",
  LOUP_GAROU: "🐺",
  LOUP_BLANC: "🐺",
  LOUP_VERT: "🐺",
  SORCIERE: "🧙‍♀️",
  VOYANTE: "🔮",
  SALVATEUR: "🛡️",
  CHASSEUR: "🏹",
  CORBEAU: "🐦‍⬛",
  MOWGLI: "🌿",
  BARBIE: "💃",
  ALIEN: "👽",
  PRETRE: "✝️",
  CUPIDON: "💘",
  HERITIER: "🧬",
  PARIEUR: "🎲",
};

/** A role's icon, sized by the surrounding text. Decorative: the role's name is always written next to it. */
export function RoleIcon({ roleId }: { roleId: RoleId }) {
  return <>{ROLE_EMOJI[roleId]}</>;
}
