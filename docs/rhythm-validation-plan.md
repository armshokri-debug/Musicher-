# Rhythm assessment acceptance — candidate
Baseline 4c7dfd08b00832bca3b8ce96439740abde929035 (CI 48959236474 passed). No physical device or educator tests claimed. Existing 12 lessons preserved.

## Timing contract
- Source: https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/getOutputTimestamp and https://www.w3.org/TR/webaudio/ (presentation coordinate, not currentTime minus timestamp as a hardware-latency measurement).
- Use a single presentation clock with event timestamps; use bounded reported output/base estimates only as fallback. No silent source switch during an attempt. Explicit uncompensated mode when output latency is unavailable.
- Grade bounds unchanged: ±60 ms perfect; ±120 good; ±200 early/late; unmatched/missed and rest semantics retained. Expiry and rest resolution use the same corrected clock plus bounded dispatch grace. No raw latency subtraction twice.
- Manual alignment is a robust estimate of the player's observed systematic residual, not an objective hardware measurement; only apply by explicit opt-in during current session, matching tap method. Save only summary locally, no audio recordings or tracking. Clear on route-change notification, suspension, background or reload. Bluetooth route changes may be invisible to the browser.
- Important remaining assessment risks: extra/distant taps outside matching windows do not reduce the score; taps cannot measure held-note duration; overlapping windows at fast subdivisions require teacher review. Existing high scores are historical, not directly comparable across timing modes. Do not equate 80% exercise score to mastery.
- Device acceptance: use known scheduled reference and independently measured acoustic output (loopback/recording and timestamp reference if available); repeated taps alone cannot establish latency. Record browser/OS/route, source mode, independent delay, repeatability, residual/dispersion, interrupted/restarted attempts, false grade/miss rate and observed clock drift. Test touch, mouse and keyboard separately. Agree thresholds with teacher and device tester before claiming accuracy. No fabricated numbers.

| Device | Built-in | Wired (where supported) | Bluetooth | Interruption/restart | Status |
|---|---|---|---|---|---|
| iPhone Safari | pending | pending | pending | pending | Not tested |
| iPad Safari | pending | pending | pending | pending | Not tested |
| Android Chrome | pending | pending | pending | pending | Not tested |
| Desktop Chromium | pending | pending | pending | pending | Synthetic CI only |
| Desktop Safari | pending | pending | pending | pending | Not tested |

## Curriculum desk review
Read all 12 practice patterns; structural consistency only, not educator sign-off.
| Lesson | Observation / teacher review task |
|---|---|
| 1 | Eight quarter-note onsets; confirm pulse/tempo guidance. |
| 2 | Same pattern at changed tempo; assess consistency across tempos. |
| 3 | Quarter and half notes; taps measure onset, not sustained duration. |
| 4 | Rest pattern; assess extra taps and boundary tolerance. |
| 5 | Eighth-note pairs; check subdivision explanations. |
| 6 | 3/4 practice only; confirm explanation of 2/4 and 4/4. |
| 7 | Dotted quarter/eighth; verify counting language. |
| 8 | Two complete 4/4 bars; the example does not encode a tie across the bar. Teacher must verify whether the intended lesson demonstrates ties. |
| 9 | 0.33+0.33+0.34 approximates thirds; review exact rational representation and fast-tempo tolerance. |
| 10 | Two complete 6/8 measures; verify dotted-quarter pulse, second group accent and Persian groove claims. Current metronome accents first pulse only. |
| 11 | Two complete 5/8 measures; no 7/8 practice. 7/8 grouping requires three groups (e.g. 2+2+3), not simply 2+3. Review title/content and accents before certification. |
| 12 | Two complete 4/4 measures; confirm mixed-rest transfer and assessment rubric. |
Teacher sign-off per lesson and bilingual comprehension testing remain required. Do not publish unreviewed new Persian repertoire.

## Software validation receipt
Commit 16855726396a4f37fb8f9f0a97fe489d746f62c3 passed full product CI run 48974733827 (including real Chromium start/cancel, assessment clock and interruption tests). Follow-up adds full calibration completion with synthetic samples in real browser context, explicit opt-in, stored summary, invalidation and reload test; pending its own CI. Keyboard controls retain normal Space activation. No hardware measurements or teacher sign-off.
