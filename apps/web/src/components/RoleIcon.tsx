import type { RoleId } from "@loupgarou/shared";
import parieurIcon from "@/assets/parieur.webp";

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
  PARIEUR: "🎲", // shown as a picture instead, see ROLE_IMAGE
};

/** Roles drawn with a picture instead of an emoji. Add an entry here (square image, ~256px) to give a role one. */
const ROLE_IMAGE: Partial<Record<RoleId, { src: string }>> = {
  PARIEUR: parieurIcon,
};

/**
 * 29 déc. 2026 — a role's icon, sized by the surrounding text like an
 * emoji: its picture if it has one, else its emoji. Decorative (the role's
 * name is always written next to it), hence the empty alt.
 */
export function RoleIcon({ roleId }: { roleId: RoleId }) {
  const image = ROLE_IMAGE[roleId];
  if (!image) return <>{ROLE_EMOJI[roleId]}</>;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={image.src} alt="" draggable={false} className="inline-block h-[1.35em] w-[1.35em] align-[-0.3em]" />
  );
}
