import type { RoleId } from "@loupgarou/shared";

/**
 * 14 déc. 2026 — decoy roles for the Afterlife of MARKED players (see
 * SOCKET_EVENTS.ADMIN_TOGGLE_PLAYER_MARK).
 *
 * Real problem being addressed: dead players see every role in the
 * Afterlife and some of them pass that on to the living. For the players
 * the admin has marked, the Afterlife role list shows:
 *   - the TRUE role of every marked player and of every dead player (a dead
 *     player's role is already public — death announcement, player list —
 *     so faking it would only expose the trick),
 *   - a DECOY role for every living unmarked player.
 *
 * Decoys are the real roles of those same players, swapped among them: the
 * role counts still match the game's composition, so nothing looks off.
 * Where possible nobody is shown their own true role.
 *
 * Stability: a decoy must not change from one refresh to the next (that
 * would look like a glitch, and two marked players comparing notes must see
 * the same thing). So each call starts from the previous assignment and only
 * changes what it has to — when someone in the set dies, gets marked, or
 * changes role (Loup Vert's power steal) — keeping every other decoy as is.
 */

export interface DecoyPlayer {
  id: string;
  roleId: RoleId;
}

export type DecoyAssignment = Map<string, RoleId>;

type Rng = () => number;

function shuffle<T>(items: T[], rng: Rng): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = a[i]!;
    a[i] = a[j]!;
    a[j] = tmp;
  }
  return a;
}

function countFixedPoints(players: DecoyPlayer[], assignment: DecoyAssignment): number {
  return players.filter((p) => assignment.get(p.id) === p.roleId).length;
}

/**
 * Swaps pairs to remove "shown their own true role" cases (that would leak
 * real information), as long as a swap strictly helps. Only players in
 * `fixable` are looked at; their swap partner can be anyone — touching one
 * already-shown decoy is a smaller cost than leaking a true role.
 */
function reduceFixedPoints(players: DecoyPlayer[], assignment: DecoyAssignment, fixable: Set<string>): void {
  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    for (const p of players) {
      if (!fixable.has(p.id) || assignment.get(p.id) !== p.roleId) continue;
      for (const q of players) {
        if (q.id === p.id) continue;
        const fp = assignment.get(p.id)!;
        const fq = assignment.get(q.id)!;
        // After swapping: p shows fq, q shows fp.
        const before = Number(fp === p.roleId) + Number(fq === q.roleId);
        const after = Number(fq === p.roleId) + Number(fp === q.roleId);
        if (after < before) {
          assignment.set(p.id, fq);
          assignment.set(q.id, fp);
          improved = true;
          break;
        }
      }
    }
    if (!improved) return;
  }
}

/**
 * @param players  the players that get a decoy: living AND unmarked.
 * @param previous the assignment returned by the previous call (or null).
 * @returns a decoy role for every player in `players`; the multiset of
 *          decoys always equals the multiset of their real roles.
 */
export function computeDecoyRoles(
  players: DecoyPlayer[],
  previous: DecoyAssignment | null,
  rng: Rng = Math.random,
): DecoyAssignment {
  const assignment: DecoyAssignment = new Map();

  // 1. Keep every previous decoy for players still in the set.
  if (previous) {
    for (const p of players) {
      const prev = previous.get(p.id);
      if (prev !== undefined) assignment.set(p.id, prev);
    }
  }

  // 2. How many of each role are needed vs. currently shown.
  const needed = new Map<RoleId, number>();
  for (const p of players) needed.set(p.roleId, (needed.get(p.roleId) ?? 0) + 1);
  const shown = new Map<RoleId, number>();
  for (const r of assignment.values()) shown.set(r, (shown.get(r) ?? 0) + 1);

  // 3. Drop decoys of roles that are now over-represented (someone holding
  //    that real role died / got marked / changed role). Prefer dropping a
  //    decoy that happens to equal its holder's true role — it was the
  //    least useful one anyway.
  for (const [role, count] of shown) {
    let surplus = count - (needed.get(role) ?? 0);
    if (surplus <= 0) continue;
    const holders = shuffle(
      players.filter((p) => assignment.get(p.id) === role),
      rng,
    ).sort((a, b) => Number(b.roleId === role) - Number(a.roleId === role));
    for (const h of holders) {
      if (surplus === 0) break;
      assignment.delete(h.id);
      surplus--;
    }
  }

  // 4. Hand out the missing roles to everyone without a decoy.
  const stillShown = new Map<RoleId, number>();
  for (const r of assignment.values()) stillShown.set(r, (stillShown.get(r) ?? 0) + 1);
  const missing: RoleId[] = [];
  for (const [role, count] of needed) {
    for (let i = (stillShown.get(role) ?? 0); i < count; i++) missing.push(role);
  }
  const unassigned = players.filter((p) => !assignment.has(p.id));
  if (unassigned.length > 0) {
    // Fresh start (or a big change): try a few random deals and keep the
    // one that shows the fewest players their own true role.
    let best: DecoyAssignment | null = null;
    let bestScore = Infinity;
    for (let attempt = 0; attempt < 25; attempt++) {
      const deal = shuffle(missing, rng);
      const candidate: DecoyAssignment = new Map(assignment);
      unassigned.forEach((p, i) => candidate.set(p.id, deal[i]!));
      const score = countFixedPoints(unassigned, candidate);
      if (score < bestScore) {
        best = candidate;
        bestScore = score;
        if (score === 0) break;
      }
    }
    for (const p of unassigned) assignment.set(p.id, best!.get(p.id)!);
  }

  // 5. Clean up any "true role shown" left over — new decoys, or an old one
  //    that became true because its holder's real role changed (Loup Vert
  //    steal). A swap only happens when it strictly helps, so an already
  //    clean assignment is returned untouched (stable across refreshes).
  reduceFixedPoints(players, assignment, new Set(players.map((p) => p.id)));

  return assignment;
}
