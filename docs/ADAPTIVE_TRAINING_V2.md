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

## Versioned data protection

The new client reads cloud manifest schemas 1 and 2, and writes schema 2 with every successful commit. The previous production adapter rejects schema 2 in both its listener and its transaction's manifest read. Firebase transaction retry checks the manifest again if a concurrent update changed it. Thus the original, unmodified v1 application cannot publish a stale offline edit over schema 2 through its normal synchronization path. The manifest's revision, program and schema are checked by the new client. Existing account data migrates in place on the next successful write. No production Security Rules change is required for the normal-client compatibility guard; this is not protection from malicious users bypassing the application with direct authenticated Firestore API writes.

The local account IndexedDB version is raised in place from 1 to 2, preserving the accounts object store, serials and pending submissions. Older open connections can block migration; the UI asks the user to close them and retry. After the upgrade, opening IndexedDB with version 1 fails instead of writing new-format local data. Pending edits from an older device are retained and processed by the existing conflict resolution after that device updates. Do not resolve such a conflict without checking both versions and exporting important unsynchronized changes.

Guest writes use a new version-2 localStorage key, with the old key read only as a fallback until the first protected save. The old key is retained so old guest changes are not deleted, but edits made subsequently in the older guest client are not automatically merged; export them separately if needed. Manual backup exports and archive-contained backups use version 2; v1 imports remain supported by the new reader, while the actual previous v1 reader rejects new exports rather than stripping the new fields. The application still uses internal version-1 normalized objects; the external version is applied on export and guest persistence.

Browser tests exercise the real production v1 code from commit 80adaa0, v1 to v2 cloud migration with an old offline edit, the existing conflict resolution, blocked IndexedDB upgrade and queue preservation, old-version open rejection, guest isolation, and v1 rejection of v2 backups. These tests run against local Firebase emulators; no production data, rules or account settings are changed. Publishing remains blocked on successful CI, real-device verification, and integration of the new training engine.

## CrossFit workload and recovery (experimental)

Dedicated CrossFit days and combined profile/CrossFit days support a separate optional `crossfit` result: explicit completed/skipped status, session RPE, optional duration in minutes, general pain and per-movement repetitions, local effort and pain. Missing values are unknown, not zero. Repetitions are additional unresisted repetitions not already counted in the profile or custom workout; local effort includes related movement, resistance and weight work without falsely converting it into equivalent repetitions. Older dedicated-day RPE is retained as session RPE; older combined-day RPE cannot be assumed to represent CrossFit. The UI records WOD data independently from the existing result and rejects detailed input without a selected status.

`assessWorkload` analyzes the last recorded program week. It reports known additional repetitions by movement, coverage gaps, minutes × session RPE for sessions with both values, high-effort sessions, local effort and pain. As provisional tuning rules, local effort 8 reduces the movement's readiness factor to 0.9 and 9–10 to 0.75; two or more CrossFit sessions at overall RPE 9–10 reduce the global factor to 0.9. Explicit per-movement recovery factors can further lower the result. These are conservative software heuristics, not validated estimates of actual physiological recovery. Missing volume or local effort blocks positive progression rather than assigning a made-up fatigue percentage. Pain remains a separate pause condition. Historical pain still requires explicit clearance.

Weekly reference budgets represent total comparable tolerable repetitions. An explicitly confirmed forecast of next week's additional workload is reserved from the budget before assigning profile repetitions. For example, 200 previous tolerated squat repetitions, a 220-repetition provisional ceiling and 120 forecast additional WOD repetitions leave at most 100 profile repetitions. No historical WOD is silently treated as a future forecast. When coverage and schedule count permit, the adapter offers a suggested forecast from recorded WOD repetitions; it remains editable and unconfirmed. Combined comparable historical totals are only exposed when the available profile and WOD records are sufficiently complete and unresisted; older referenceCandidates remain profile-only and may omit CrossFit workload. Custom/resisted work remains distinct and requires review. Unknown next-week forecast blocks progression for affected movements; previews are not yet safe for automatic activation without confirmation.

The production training generator is still unchanged. A recovery and forecast confirmation UI, within-week reallocation, cadence/rest adaptation, calendar integration and activation remain to be implemented. CrossFit fields are not a physiological model of weighted or unrelated activity and do not infer sleep/recovery. Four additional history tests and one browser test cover local fatigue, unknown feedback, workload reservation, pain, schema round trips and independent sync of combined-day data.

## Pacing, rest and uninterrupted effort (experimental)

The optional result field `uninterrupted` means that the athlete reports completing the recorded sets without stopping inside a set. It is not inferred from the aggregate count or the number of sets. Explicit false marks the result partial for adaptation; unknown continuity prevents positive long-set progression. The app cannot independently verify movement quality or pauses. Per-task `restSeconds` is the recorded average between sets and `activeSeconds` is the total active time excluding between-set rest. Planned rest and cadence are kept separate from these observations. Cadence is calculated from explicit actual sets and measured time only when continuity is confirmed; a numerical result outside 1–300 repetitions/min is discarded. That interval is a software validation bound, not a recommended training speed.

Repetition progression takes priority. When the planned set distribution is unchanged and two recent, distinct, comparable, easy (RPE 1–6), uninterrupted detailed results confirm the prescribed rest, a strength session can shorten its pause by 15 seconds (floor 90), or a density session by 5 seconds (floor 30). These are rest intervals between sets, not EMOM cycle lengths. They do not automatically inherit historical EMOM timing. If a workout is hard or recovery is reduced, the engine can lengthen the pause and reduce repetitions. It will not simultaneously increase volume and shorten rest.

For long sets, an explicit athlete-selected cadence goal is optional. With two recent comparable uninterrupted timed sets at the same planned count and compatible cadence target, the first cadence target is no faster than the slower observed average. Later increases are at most approximately 5%, rounded to integer repetitions/min (minimum step one), and limited to the supported observed cadence plus one repetition/min and the selected goal. When volume increases, the cadence target is held or eased rather than increased. Missing timing or unconfirmed continuity prevents cadence progression. A missed cadence target leads to recalibration; fatigue or interrupted work can reduce it. The time estimate is recomputed if the weekly volume cap changes the prescribed count. These values remain provisional targets; do not sacrifice movement technique for cadence or compress rest despite fatigue.

The new task fields and continuity feedback are optional and preserved by JSON and Firestore record validation. The UI displays prescribed rest/cadence when present and collects continuity feedback; the adaptive generator and goal confirmation UI are still not activated. Six additional engine tests, one history test and the expanded existing browser test cover pacing, missing evidence, fatigue, independent progression, timing, validation and sync after offline restart.

## Remaining-week revision (experimental)

The current-week revision is explicitly reduction/hold only; positive progression belongs to the next weekly prescription. The UI requires an athlete-confirmed tolerable weekly reference, remaining additional-volume reserve, and readiness per movement. The reserve must cover upcoming WOD/custom work and any underreported past work, without recounting known additional repetitions. Recorded actual repetitions and known additional volume are deducted from the ceiling first. An unknown profile result reserves its original target or a greater entered amount; this is a placeholder, not a measured exposure. Incompatible band/assisted work is retained rather than falsely converted to bodyweight equivalents. Any recorded pain removes eligible future affected tasks, subject to the same date and record protections. Incompatible or already exhausted budgets are shown explicitly.

Only the latest existing non-test week is eligible. Today, earlier dates, days with any result record (including a future record), and days with extra exercises are immutable. No new sessions are inserted. The original task identifiers and existing schedule are retained for revised tasks, individual sets cannot grow, known rest cannot shorten, cadence cannot increase, and empty future training days return to recovery or CrossFit-only status. Earlier plans, maxima, logs and custom sessions are preserved. The preview does not save anything; the confirmation recomputes from the same complete record signature and local date. A changed record or midnight invalidates it.

Account revisions require synchronized state and an exact previous record snapshot at local commit time. A persistent guarded revision marker protects the transaction from a competing cloud change: if the remote revision advances before the guarded write is acknowledged, the client retains both versions, forbids overriding the remote history with the stale local plan, and requires accepting the cloud state before recalculation. The local backup remains downloadable, including any subsequently queued local edits; those edits must be reviewed before accepting the cloud copy. The guest store retains its existing compare-and-save guard. This is normal-client synchronization protection, not defense against direct authenticated API manipulation. Tests cover source immutability, future dated records, extra exercises, missing workload, pain, stale previews, budgets, synchronization races and browser confirmation.

The legacy next-week generator is still active; the adaptive next-week activation, resistance-specific handling, confirmed readiness and forecast input for new weeks, pain-event clearance, and real-device validation remain pending.

## Activation of Engine 2.0

The existing program retains its historical plans and results. The latest legacy week offers an explicit transition action; once a new adaptive week is confirmed, subsequent week generation uses Engine 2.0. New programs initially retain the legacy onboarding week. A preview requires confirmed tolerated unresisted weekly volume, additional-volume forecast, per-movement readiness, optional cadence goals, and a separate reference for each enabled band. Maxima displayed in the preview require athlete confirmation; they can be updated via the existing maxima dialog. Legacy task prescriptions are not treated as directly equivalent adaptive role doses. The transition uses maximum-based calibration within confirmed budgets and reduces readiness after recent incomplete or difficult work.

The selected band code is never increased automatically. The resistance-specific strength slot uses its own reference, same-band history and explicit detailed easy observations. Zero reference defers that slot. The band budget is the available tolerated volume after other resisted activity; it is not an equivalence conversion. Future bodyweight tasks can be reduced independently of preserved band tasks in an adaptive week. Midweek automatic band dose changes are not implemented except removing future painful movements.

Pain clearance records exact event keys and fingerprints. A new or edited painful result invalidates an earlier clearance. The athlete explicitly confirms resolved symptoms and readiness to return; the first cleared week uses a readiness ceiling of 0.5 for that movement. Persistent symptoms require review instead of forcing progression. The weekly preview uses the existing calendar slot selection without generating automatic maximum attempts, respects past dates, and schedules deloads on fixed recovery weeks, by explicit request, or when two or more movement readiness factors are at most 0.75. Maxima must be updated through the manual maximum workflow. Historical calendar dates and results are preserved by activation; explicit existing settings reset/reschedule actions retain their prior semantics.

Adaptive metadata is included in the validated plan record. Creation uses the guarded synchronization and stale-preview checks. Tests cover activation, workload budgets, bands, clearance, calendar behavior, backup/record round trips and cross-device sync. The existing legacy training generator remains available for the legacy path and its exact 384-week regression comparison. Final CI, manual Safari/iPhone checks and practical calibration are required before production release.

## Final audit and release validation

Adaptive tasks require explicit actual repetitions: checking a task does not fill the planned count. Zero is a valid recorded result. Legacy aggregate entry behavior remains compatible. Explicitly interrupted or movement-painful historical maximum attempts are excluded from maximum progression; legacy attempts with no continuity evidence retain the original behavior. Session summaries also recognize movement-level and CrossFit pain. Prescriptions display the actual target RPE and chosen band, and the next-week preview warns when external forecast alone exceeds the bodyweight reference ceiling.

The Google emulator test waits for both presence and readiness of its authentication control, avoiding a null DOM dereference without bypassing the actual sign-in or corruption checks. A full integration trajectory test exercises 384 program weeks (six legacy initial weeks followed by 378 adaptive weeks), including schedule selection, separate resistance budgets, history preservation, varying fatigue, deload, pain, clearance, and the 64-week limit. These simulations do not predict physiological gains.

Before production release, use an isolated test account and a verified JSON backup. On Mac and iPhone Safari, check activation and cancellation, existing-week preservation, per-set and zero-repetition input, explicit continuity and RPE, CrossFit details, band selection, pain pauses and clearance, current-week reduction, reload/offline persistence, cross-device synchronization and conflict recovery. Do not migrate the real training account merely to test the release. The repository branch remains a draft until the latest CI and these manual checks have passed; the live site is not changed by branch commits.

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


## Engine 2.1: same-day CrossFit assistant, first increment

On combined adaptive training days, the athlete selects whether the WOD loads each movement or the same muscle groups. Unaffected exercises can be recommended before the WOD; overlapping exercises wait until actual WOD data are entered. Completed WOD feedback uses the existing separate repetition, local effort, systemic RPE and pain fields. The assistant never increases a set, reserves the remaining weekly plan, uses the greater of forecast and known external volume rather than counting both, and conservatively reduces recommendations when earlier external repetitions are unknown. Local effort 5–6 permits at most 75% of the original set, 7–8 at most 50%, and 9–10 or overall WOD RPE 9–10 pauses additional work. Overall RPE 8 caps the factor at 75%. Pain and missing current workload data block the affected recommendation. These factors are provisional heuristics, not validated physiological thresholds.

The recommendation is intentionally read-only. It does not replace plan targets, change the Firestore schema, write guessed actuals or mark a result completed. A user-entered or already recorded result is not recalculated. Timing choices and recommendations are transient, and changing inputs invalidates the displayed advice. Save actual profile and WOD results separately after both parts of the session. A reduced result may still be classified as partial against the original prescription, and is not evidence for increasing the following week's workload. Persisted timing and adjusted-target-aware history are a subsequent increment. Band and assisted work require manual assessment. No new recommendation is generated for legacy or test weeks. The next-week form now identifies missing inputs, and the readiness explanation distinguishes missing evidence from actual fatigue.
