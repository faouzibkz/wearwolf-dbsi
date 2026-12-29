"use client";

/**
 * Ambient sound cues, synthesized on the fly with the Web Audio API — no
 * external audio files to host or license. Every cue checks the caller's
 * `enabled` flag (which should always be `state.soundEffectsEnabled`, the
 * server-authoritative global switch the admin controls) so a single
 * toggle mutes every player at once.
 */

let audioCtx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) audioCtx = new Ctor();
  if (audioCtx.state === "suspended") void audioCtx.resume();
  return audioCtx;
}

function tone(
  ctx: AudioContext,
  freq: number,
  startAt: number,
  duration: number,
  type: OscillatorType = "sine",
  peakGain = 0.15,
) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0, startAt);
  gain.gain.linearRampToValueAtTime(peakGain, startAt + 0.03);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
  osc.connect(gain).connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + duration + 0.05);
}

/** Night falls: a low, slow rising-then-falling tone evoking a distant howl. */
export function playNightHowl(enabled: boolean): void {
  if (!enabled) return;
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sawtooth";
  osc.frequency.setValueAtTime(180, now);
  osc.frequency.linearRampToValueAtTime(420, now + 0.6);
  osc.frequency.linearRampToValueAtTime(150, now + 1.6);
  gain.gain.setValueAtTime(0, now);
  gain.gain.linearRampToValueAtTime(0.14, now + 0.15);
  gain.gain.linearRampToValueAtTime(0.09, now + 1.2);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.9);
  osc.connect(gain).connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 2);
}

/** Morning: a bright, quick ascending triad evoking a rooster crow. */
export function playMorningRooster(enabled: boolean): void {
  if (!enabled) return;
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  [660, 880, 990].forEach((freq, i) => tone(ctx, freq, now + i * 0.12, 0.22, "square", 0.1));
}

/** Someone died: a low, resonant bell toll. */
export function playDeathBell(enabled: boolean): void {
  if (!enabled) return;
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  tone(ctx, 220, now, 1.4, "sine", 0.18);
  tone(ctx, 440, now, 1.0, "sine", 0.07);
}

/** A Chef du village is elected: a short, bright triumphant chime. */
export function playChefFanfare(enabled: boolean): void {
  if (!enabled) return;
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  [523, 784, 1046].forEach((freq, i) => tone(ctx, freq, now + i * 0.09, 0.3, "triangle", 0.14));
}

/**
 * It's this player's turn to vote: a short, attention-grabbing two-note
 * ping. Distinct from playChefFanfare's three-note triumphant chime — this
 * needs to read as "look at your screen now", not "congratulations",
 * because the day vote is a strict one-at-a-time turn queue (see
 * DayVoteQueue.ts) with a real per-voter timeout that silently skips
 * whoever doesn't act in time. Without an audible cue, a player not staring
 * at their screen the instant their turn arrives has no way to know it's
 * their turn until it's already over.
 */
export function playYourTurnChime(enabled: boolean): void {
  if (!enabled) return;
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  tone(ctx, 740, now, 0.16, "triangle", 0.16);
  tone(ctx, 988, now + 0.12, 0.22, "triangle", 0.16);
}

/**
 * Game over: a short arpeggio, brighter for the village, darker for the
 * wolves. `winner` is typed as the full `Team` (which also includes
 * "SOLO" for the Alien) even though the Alien never actually wins — see
 * VictoryConditions.ts — so the only way this ever sees "SOLO" is the rare
 * stalemate ending where he's the last one standing; that case reuses the
 * darker wolves motif below rather than getting a third bespoke sound.
 */
export function playVictoryFanfare(enabled: boolean, winner: "VILLAGE" | "LOUPS" | "SOLO" | "AMOUREUX" | "PARIEUR"): void {
  if (!enabled) return;
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  // 14 déc. 2026 — a winning couple (Cupidon) gets the bright motif too; so does a winning Parieur.
  const notes = winner === "VILLAGE" || winner === "AMOUREUX" || winner === "PARIEUR" ? [523, 659, 784, 1046] : [220, 246, 196, 174];
  notes.forEach((freq, i) => tone(ctx, freq, now + i * 0.16, 0.35, "triangle", 0.16));
}
