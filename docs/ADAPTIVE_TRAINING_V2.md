# Adaptive Training Engine 2.0 — prototype contract

Status: experimental, not connected to the production UI or stored plans. The legacy engine and Firebase records are unchanged.

## Objectives

- Train uninterrupted repetitions in the selected movement technique; strict pull-ups are a distinct capacity when the goal uses kipping or butterfly.
- Prescribe submaximal work, density work and long continuous sets independently for each exercise.
- Use actual completed sets, exercise RPE and previous exposure to calibrate volume. A missed session alone is not evidence of reduced capacity.
- Keep existing plans and results immutable. Changing the engine must not rewrite past results or silently replace future plans.

## Prototype inputs

`prescribeTask` accepts exercise, variant, role, confirmed maximum, week index, chronological history, readiness (0.5–1), deload flag, and explicit pain clearance. `prescribeWeek` groups tasks, selects two or three sessions based on CrossFit frequency and optionally applies a per-exercise reference volume.

History rows contain week, weekType (work/deload/test), exercise, variant, role, planned setTargets, status (completed/partial/skipped), actualSets (preferred), actualTotal (legacy fallback), exercise rpe, and pain. No future rows are considered. No positive progression from a missing exercise RPE. The aggregate fallback cannot prove that each set was completed; its growth is therefore more conservative. History must be normalized and deduplicated by the future adapter.

## Heuristic calibration targets (not clinical or validated prescriptions)

| Role | Initial fraction of confirmed consecutive repetition maximum | Sets | Per-set ceiling |
|---|---:|---:|---:|
| Strength endurance | 45% | 3 | 60% |
| Density | 20%; pull-ups 24% | 6 | 30% |
| Continuous long set | 70% | 1 | 85% |

The percentages refer to a consecutive-repetition maximum, not a percentage of one-repetition maximum (1RM). Rest is provisionally 150 seconds for repeated strength-endurance sets and 60 seconds for density sets. The long role has one set. All caps are tuning parameters, not evidence-based injury thresholds.

- With comparable prior work, begin from the previous prescription, not the higher theoretical target.
- Two recent easy completed exposures can increase volume 5% (10% with both detailed set records and RPE 1–4); integer rounding can add one total repetition. Progression stops at role ceilings.
- RPE 9–10 or incomplete performance reduces work. A detailed short set limits the following workload.
- No positive progression after one easy exposure, a skip, an extended gap or uncertain feedback.
- Recent poor readiness reduces the proposed volume. A deload uses 60% of the calculated load and is not the following work baseline.
- Reported pain pauses the affected exercise until explicitly cleared. Unknown or very low maximum, and a recorded zero-rep attempt, require reassessment rather than forced exercise.
- Optional referenceVolume is a verified comparable work-week exposure in repetitions, excluding deload weeks; cap the total proposal at 110% (one-repetition rounding exception), not a claim that this increase is safe for every athlete. Pull-up variants share this crude exposure budget without sharing strength progression. A zero reference produces deferred work, not a forced return. Additional CrossFit exercise volume and resistance load require separate accounting before production integration.

## Legacy history adapter

`inspectTrainingHistory` validates a copy of the existing backup and reports prescribed roles, reported totals, separate session and exercise RPE, missing feedback, extra exercises, CrossFit exposure and candidate weekly volume. It does not invent actual set splits, fill missing totals with targets, or treat a global session RPE as movement RPE. A marked task with a reported total is self-reported evidence, not proof of correct technique or individual set completion. A recorded zero with an unchecked task is treated as a skip; positive unchecked totals require review.

The historical pull-up technique is not stored per task; strict strength work is identified by its explicit prescription except for assisted calibration. The caller must explicitly confirm the legacy goal technique before other pull-up records inform technique-specific progression. Missing recent comparable feedback remains in history so it cannot be bypassed to promote based on older easy work. Pain without a movement identifier is attributed conservatively to all exercises prescribed for that session; unidentified extra-exercise pain requires review of all three movements.

Reference candidates are recent reported unresisted work-week totals with complete recorded feedback, excluding weeks with mixed resistance or additional movement work; they are incomplete if CrossFit contributed unknown repetitions. They are never automatically accepted. `previewAdaptiveWeek` requires explicit reference volumes for all three movements and returns only a non-persisted proposal. Confirmed volumes must reflect comparable tolerable workload; the cap is not a physiological guarantee. The adapter exposes CrossFit day RPE separately from the profile-session RPE when the two cannot be distinguished.

Eight history adapter tests exercise the real legacy generator, manual maxima, missing and contradictory logs, pain, extra work, read-only JSON and Firestore record round trips, and duplicate-feedback protection. No production schema or UI changes yet.

## Detailed result format and UI (experimental)

The optional task fields `setTargets`, `variant` and `restSeconds` support unequal sets and explicit technique. `reps` remains the first set's prescribed repetitions for legacy display compatibility, while `target` equals the sum of all prescribed sets. Existing equal-set tasks remain unchanged.

Results may include `taskFeedback` keyed by task identifier: optional actualSets (all planned positions, zero for an unperformed set), restSeconds (average rest), activeSeconds (total active exercise time excluding rest), and pain. Detailed values are validated against the existing recorded total and task identity. Exercise and session RPE accept 1–10; no low scores are inferred from older records. Old records remain readable without inventing set-level data. The optional expandable editor retains the fast aggregate entry and requires explicit set input; totals are updated from complete sets. The history adapter consumes detailed records and distinguishes exercise-specific pain from the old session-wide pain flag. Timing is recorded but not yet used to prescribe cadence or rest.

**Release blocker:** older cached clients silently discard unrecognized fields and reject RPE below 5. This is backward-readable by the new client, not safe bidirectional compatibility with old clients. Do not publish until a versioned write/migration guard prevents old sessions from overwriting the new format, including offline clients and account/guest backup restore. The current branch is an unpublished experiment. The legacy generator is still active; the new prescription engine remains preview-only. A real iPhone and Mac test is required after integration.

## Before integration

1. Inspect and normalize actual legacy training history; do not infer missing set splits or exercise RPE from session RPE. Keep existing plans and data unchanged. Confirm reference volume, handling of unverified maxima, and transition calibration.
2. Add versioned task and result fields (per-set targets/actuals, movement-specific RPE, rest and elapsed time, stop reason, pain and explicit clearance linked to its event). Keep old backup and Firestore decoding valid. Existing aggregate result remains readable.
3. Add a preview for future sessions with explicit confirmation; never alter a logged day, an open draft or another device's changes. Make updates atomic and regression-test sync, exports/imports, offline and conflict resolution.
4. Quantify CrossFit and resistance-band/weighted work separately. Add readiness signals, adjustable cadence goals, and feedback-driven deload decisions. Fixed calendar-based training days alone do not measure fatigue. Introduce a nonmaximal calibration option after gaps or an unknown maximum.
5. Test monotonic and adversarial trajectories, low and high maxima, missing data, contradictory feedback, large transitions, and UI/Firestore/WebKit. Simulations show software behavior only, not physiological improvement or a guarantee of reaching 100/200/300.
6. Retest on a real iPhone and Mac before activation. Do not prescribe an aggressive workload merely because the uncalibrated formula suggests it.

## References

- ACSM 2026 position stand, PMID 41843416, https://pubmed.ncbi.nlm.nih.gov/41843416/
- Methods for Regulating and Monitoring Resistance Training, PMID 33312273, https://pubmed.ncbi.nlm.nih.gov/33312273/
- Changes in Absolute and Relative Muscular Endurance After Resistance Training, PMID 40153563, https://pubmed.ncbi.nlm.nih.gov/40153563/

These support considering specificity, monitoring effort and standardized cadence; none validates this prototype's numerical coefficients or extreme repetition goals.
