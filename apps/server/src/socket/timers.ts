import type { Server } from "socket.io";
import type { Phase, TimerConfig } from "@loupgarou/shared";
import type { GameEngine } from "@loupgarou/game-engine";
import { forceNextPhase } from "./forceNextPhase.js";
import { pushAllPrompts } from "./sync.js";

const timers = new Map<string, NodeJS.Timeout>();

/**
 * What runs right after a timer has changed the game (auto-advance, forced
 * night step, blocker auto-resolve). handlers.ts registers its full sync()
 * here at load time, so a timer-driven change gets EXACTLY the same
 * follow-up as a player's or admin's action — including the one-shot
 * GAME_ENDED emission (end screen, MVP vote, history/rating/XP). Before
 * 14 déc. 2026 the timers only re-scheduled and re-broadcast, so a game
 * that ENDED on a timeout (night timer, last voter skipped, dead Chef /
 * Chasseur running out of time) never sent GAME_ENDED until someone
 * happened to act again. Injected rather than imported because handlers.ts
 * already imports this module (a direct import would be circular). The
 * default is only used by tests that drive timers.ts without handlers.ts.
 */
let afterTimerMutation: (io: Server, engine: GameEngine) => void = (io, engine) => {
  schedulePhaseTimer(io, engine);
  pushAllPrompts(io, engine);
};
export function setAfterTimerMutation(fn: (io: Server, engine: GameEngine) => void): void {
  afterTimerMutation = fn;
}

/**
 * Tracks, per game code, a fingerprint of "whatever this deadline is
 * currently for" (phase + whichever sub-state actually matters for
 * timing — current speaker, vote round, night/day number, or the set of
 * pending blockers). schedulePhaseTimer() runs after EVERY state mutation
 * (any chat message, vote, night action — see handlers.ts's sync()), so
 * without this, every unrelated action would blow away and recompute
 * phaseEndsAt from scratch, making the on-screen countdown visibly jump
 * back up to full duration mid-count (the exact bug reported: "30 29 28
 * 27... suddenly 40"). The fingerprint only changes when something that
 * should genuinely reset the clock happens (new phase, new speaker, new
 * vote round); any other call is a no-op for the deadline, though the
 * pending setTimeout is still recreated every time so it stays anchored to
 * the ALREADY-established deadline rather than restarting a full duration.
 */
const timerFingerprints = new Map<string, string>();

function computeTimerFingerprint(engine: GameEngine): string {
  if (engine.hasPendingBlockers()) {
    return [
      "BLOCKER",
      engine.getPendingChasseurShooterIds().slice().sort().join(","),
      engine.getPendingChefSuccessionDeadChefId() ?? "",
    ].join("|");
  }
  const s = engine.getPublicState();
  return [
    s.phase,
    s.nightNumber,
    s.dayNumber,
    s.currentSpeakerId ?? "",
    s.dayDiscussionCurrentSpeakerId ?? "",
    s.tieDefenseCurrentSpeakerId ?? "",
    engine.getDayVoteRound(),
    s.dayVoteCurrentVoterId ?? "",
    s.secondDebateChoicePending ? "CHOICE_PENDING" : "",
    s.secondDebateCurrentSpeakerId ?? "",
    // Cahier de charge #2 §17.1 — SEQUENTIAL night mode only: the step
    // index within night N. Without this, the fingerprint would stay
    // identical across every step of the same night (phase/nightNumber
    // alone don't change step-to-step), so schedulePhaseTimer would never
    // recognize "a new step started" as a genuinely new deadline and the
    // countdown would keep counting down from whatever night 1's very
    // first step had left, instead of resetting for each role's own
    // configured duration.
    engine.isSequentialNightMode() ? `STEP:${engine.getNightStepProgress().stepIndex}` : "",
  ].join("|");
}

const PHASE_TIMER_KEY: Partial<Record<Phase, keyof TimerConfig>> = {
  CHEF_CANDIDACY: "chefCandidacy",
  CHEF_DEBATE: "chefDebate",
  CHEF_VOTE: "chefVote",
  CHEF_REVEAL: "chefReveal",
  // DAY_1_DISCUSSION deliberately reuses the "dayDiscussion" timer value
  // (not its own "day1Discussion" config field, which still exists in
  // TimerConfig but is no longer admin-configurable) — day 1's discussion
  // and every later day's discussion are now the same per-speaker
  // mechanic, so they share one duration.
  DAY_1_DISCUSSION: "dayDiscussion",
  NIGHT: "night",
  MORNING: "morningReveal",
  DAY_DISCUSSION: "dayDiscussion",
  // Reuses the "dayDiscussion" duration for both the Chef's choice window
  // and each bonus speaker's turn — see GameConfig.secondDebateSlots's doc
  // comment in packages/shared/src/types.ts for why there's no dedicated
  // timer field for this phase.
  CHEF_SECOND_DEBATE: "dayDiscussion",
  DAY_VOTE: "dayVote",
  DAY_VOTE_RESULT: "dayVoteResult",
  TIE_DEFENSE: "tieDefense",
};

export function clearPhaseTimer(code: string): void {
  const t = timers.get(code);
  if (t) {
    clearTimeout(t);
    timers.delete(code);
  }
}

/**
 * A pending Chasseur shot and/or Chef succession can interrupt NIGHT
 * resolution or a DAY_VOTE elimination at any moment. When that happens the
 * surrounding phase does NOT change — `engine.getPhase()` still reports
 * "NIGHT" or "DAY_VOTE" while the game is really just parked, waiting on
 * one specific player's decision (see GameEngine.hasPendingBlockers()).
 *
 * This matters for scheduling: if we naively rescheduled that surrounding
 * phase's own (much longer) timer while blocked, it would eventually fire
 * and call resolveNightAndProceed() / tallyDayVoteAndProceed() a SECOND
 * time on top of an already-resolved night/vote — re-running resolution,
 * re-applying wolf/vote effects, and in the DAY_VOTE case landing on a
 * vote tally over an already-cleared ballot (which corrupts into a bogus
 * "everyone's tied" state). So: whenever a blocker is pending, we schedule
 * a dedicated, much shorter deadline for THAT decision instead, and let
 * GameEngine.resolvePendingBlockersIfAny() auto-pick a random target once
 * it expires. Only once every blocker clears does the surrounding phase's
 * normal timer resume.
 */
function schedulePendingBlockerTimer(io: Server, engine: GameEngine): void {
  const code = engine.getCode();
  const fingerprint = computeTimerFingerprint(engine);
  const seconds = Math.max(engine.getConfig().timers.chasseurShot, engine.getConfig().timers.chefSuccession);

  if (timerFingerprints.get(code) !== fingerprint || engine.getPhaseEndsAt() === null) {
    engine.setPhaseTimer(seconds);
    timerFingerprints.set(code, fingerprint);
  }

  if (!engine.getConfig().autoProgress || engine.getPublicState().paused) return;

  const delayMs = Math.max(0, engine.getPhaseEndsAt()! - Date.now());
  const timeout = setTimeout(() => {
    try {
      engine.resolvePendingBlockersIfAny();
      // See the matching comment in schedulePhaseTimer's own setTimeout
      // below for why this order (schedule THEN push, never the reverse)
      // matters: pushAllPrompts must never broadcast before
      // schedulePhaseTimer has had a chance to set a fresh phaseEndsAt for
      // whatever comes next.
      afterTimerMutation(io, engine);
    } catch (err) {
      console.error("[timer] pending-blocker auto-resolve failed", err);
      // Do NOT let a failed auto-resolve permanently kill this game's timer
      // chain (see the matching comment in schedulePhaseTimer's own catch
      // block below for the full story) — best-effort re-arm so the next
      // tick gets a chance to recover instead of the game silently hanging
      // forever with a countdown that reaches zero and does nothing.
      try {
        schedulePhaseTimer(io, engine);
        pushAllPrompts(io, engine);
      } catch (err2) {
        console.error("[timer] pending-blocker recovery reschedule also failed", err2);
      }
    }
  }, delayMs);

  timers.set(code, timeout);
}

/**
 * Called after every state mutation. Idempotent: `phaseEndsAt` (the UI
 * countdown deadline) only actually moves when the timer fingerprint shows
 * something timing-relevant genuinely changed (new phase, new speaker, new
 * vote round) — see computeTimerFingerprint(). Only schedules an actual
 * auto-advance `setTimeout` if the admin has `autoProgress` enabled and the
 * game isn't paused. Because this function is re-invoked after every
 * mutation (including the timer's own auto-advance), phases chain
 * automatically end-to-end without any separate "scheduler loop".
 */
export function schedulePhaseTimer(io: Server, engine: GameEngine): void {
  const code = engine.getCode();
  clearPhaseTimer(code);

  if (engine.hasPendingBlockers()) {
    schedulePendingBlockerTimer(io, engine);
    return;
  }

  const phase = engine.getPhase();
  const key = PHASE_TIMER_KEY[phase];

  if (!key) {
    engine.setPhaseTimer(null);
    timerFingerprints.delete(code);
    return;
  }

  // Cahier de charge #2 §17.1 — SEQUENTIAL night mode only. Every OTHER
  // phase (including a plain SIMULTANEOUS night) keeps using the single
  // flat `timers.night` duration below, completely unchanged.
  const isSequentialNight = phase === "NIGHT" && engine.isSequentialNightMode();

  const fingerprint = computeTimerFingerprint(engine);
  if (timerFingerprints.get(code) !== fingerprint || engine.getPhaseEndsAt() === null) {
    // Genuinely new deadline: new phase, new speaker, new vote round, new
    // night step, etc. In SEQUENTIAL mode each step gets its OWN
    // admin-configured duration (falling back to timers.night if for some
    // reason there's no current step — e.g. a pending blocker already
    // handled above, or the night is about to resolve) instead of one
    // flat per-night duration.
    const seconds = isSequentialNight
      ? engine.getCurrentNightStepDurationSeconds() ?? engine.getConfig().timers.night
      : engine.getConfig().timers[key];
    engine.setPhaseTimer(seconds);
    timerFingerprints.set(code, fingerprint);
  }
  // Else: an unrelated action happened mid-phase (chat, another player's
  // vote, a night action) — leave the existing phaseEndsAt exactly where
  // it is instead of resetting the visible countdown back to full.

  if (!engine.getConfig().autoProgress || engine.getPublicState().paused) return;

  // Always re-anchor the actual setTimeout to the REMAINING time until the
  // established deadline (not a fresh full duration) — this is what keeps
  // the real auto-advance firing on schedule even though this function gets
  // called repeatedly throughout the phase.
  const delayMs = Math.max(0, engine.getPhaseEndsAt()! - Date.now());
  const timeout = setTimeout(() => {
    try {
      if (isSequentialNight) {
        // Timer-expiry path for the CURRENT step only (see its own doc
        // comment on GameEngine.forceAdvanceNightStep): force-SKIPs
        // whoever's still owed an action this step (harmless no-op for
        // every role except a forced-nightfall Alien, whose mandatory
        // guess gets auto-resolved at random instead), then advances —
        // possibly straight through several more already-complete steps,
        // or all the way to resolving the night into MORNING.
        engine.forceAdvanceNightStep();
      } else if (phase === "CHEF_DEBATE") {
        engine.advanceChefSpeaker();
      } else if (phase === "DAY_1_DISCUSSION" || phase === "DAY_DISCUSSION") {
        engine.advanceDaySpeaker();
      } else if (phase === "CHEF_SECOND_DEBATE") {
        // Two different deadlines share this one phase: the Chef's window
        // to CHOOSE bonus speakers (times out to "nobody chosen" — straight
        // to the vote), and — once chosen — each bonus speaker's own turn
        // (times out like any other passe-la-parole timeout).
        if (engine.isSecondDebateChoicePending()) {
          engine.endChefSecondDebate();
        } else {
          engine.advanceSecondDebateSpeaker();
        }
      } else if (phase === "TIE_DEFENSE") {
        engine.advanceTieDefenseSpeaker();
      } else if (phase === "DAY_VOTE") {
        // Per-voter turn timeout: skip whoever's turn it currently is (no
        // vote recorded) and advance the queue. If that was the last voter,
        // skipCurrentDayVoter() itself triggers the tally/phase transition.
        engine.skipCurrentDayVoter();
      } else {
        forceNextPhase(engine);
      }
      // schedulePhaseTimer MUST run before pushAllPrompts, not after: it's
      // the only thing that ever calls engine.setPhaseTimer() to compute a
      // FRESH phaseEndsAt for the phase/speaker/step we just transitioned
      // into above. Every broadcast pushAllPrompts sends
      // (GAME_STATE.phaseEndsAt, NIGHT_PROMPT/NIGHT_STEP_STATE's
      // deadlineAt) reads engine.getPhaseEndsAt() at the instant it's
      // called — get this order backwards and every client briefly
      // receives the PREVIOUS phase's already-expired deadline (rendering
      // "0:00", or a countdown that doesn't reset to the new phase's full
      // duration) until some unrelated LATER action happens to trigger
      // another broadcast that finally carries the corrected value. This
      // was a real, longstanding bug hitting every auto-advance — day
      // discussion, day vote, chef debate, night actions, all of them —
      // not something specific to any one phase.
      afterTimerMutation(io, engine);
    } catch (err) {
      // CRITICAL: this catch existed before but only ever logged and gave
      // up — it did NOT reschedule anything. Every auto-advance (including
      // the CHEF_SECOND_DEBATE -> DAY_VOTE and DAY_VOTE per-voter-skip
      // transitions) runs through this exact callback, so ANY exception
      // here — even a transient/unexpected one — used to permanently kill
      // this game's entire auto-progress chain: no further timer would
      // EVER fire again for this game, no matter how long anyone waited,
      // with no error shown to any client. That's a real, serious failure
      // mode (a countdown that reaches zero and does nothing, forever) —
      // this is very likely what caused a real stuck-vote report. Recover
      // by re-broadcasting state and re-arming the timer chain from
      // whatever the CURRENT engine state actually is, so a transient
      // failure can self-heal on the next tick instead of hanging the game
      // forever.
      console.error("[timer] auto-advance failed", err);
      try {
        schedulePhaseTimer(io, engine);
        pushAllPrompts(io, engine);
      } catch (err2) {
        console.error("[timer] auto-advance recovery reschedule also failed", err2);
      }
    }
  }, delayMs);

  timers.set(code, timeout);
}
