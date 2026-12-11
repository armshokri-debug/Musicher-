# Learner journey review — pinned baseline

Source: product draft PR #1, `e4a31c3e3c7712a8aed00af3736e7cd3085e869f`, verified product CI run 48535846083. This is a code/content review, not learner usability research or a teacher-certified curriculum audit.

| Area | Existing evidence | Finding / priority |
|---|---|---|
| Piano (37 lessons) | Bilingual lesson contracts, course isolation, virtual keyboard and score practice code | Preserve baseline. End-to-end physical/device performance and pedagogical acceptance are not established; no change proposed here. |
| Rhythm (12 lessons) | Timing boundary, rest, stale scheduling and real Chromium audio lifecycle tests | Preserve tested functionality. Hardware latency remains unmeasured. |
| Ear (10 lessons) | Bilingual contracts and boot/course isolation | Confirmed incorrect grading: lesson 3 and lesson 10 share a step/skip generator that clamps the ending pitch without adjusting the answer. Example: starting MIDI 50, downward interval 7, becomes MIDI 48 (2 semitones), but label remains skip. Fix in this draft; independently derive intervals from generated note names in regression tests. |
| Ear practice integrity | Source review of play/answer handlers | Answers can be submitted before playback; neutral intervals use a different timbre on the second note. Evaluate a listening-completion gate and consistent timbre separately; do not claim these are fixed. |
| Progress/export | Existing browser acceptance | Preserve existing keys, format, guards and export. No infrastructure change. |

Acceptance for the present fix: every generated step is 1–2 semitones and skip is 3–7, ascending and descending, within MIDI 48–72; deterministic boundary grid covers 2,000 challenges. All original CI gates retained. No new dependencies, new modules, design changes or deployment. Remaining learner journey and teacher review require actual device and user evidence.

## Ear listening integrity follow-up

Baseline `84b1c3f` passed full product CI (48893435646). This change requires the current question's scheduled Web Audio phrase and release to finish on a running audio clock before choices unlock. Answer and next handlers enforce the same state; canceled, hidden, switched or failed playback cannot authorize a new answer. The existing voice engine is reused with an explicit cancellation hook; ordinary timed/held playback is unchanged. All notes in a question use the selected instrument, eliminating the separate setar timbre cue for koron. Added real Chromium acceptance to the existing browser suite. Hearing by a human, output device latency, Safari and pedagogy are not established by this test. No new dependencies, data format changes, lesson changes or SFP module transfer.
