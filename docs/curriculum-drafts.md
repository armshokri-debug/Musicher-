# MUSICHER — bilingual curriculum drafts (experimental, no teacher approval)

All outlines below are drafts prepared for educator review. Nothing here is
shipped as lessons, nothing is teacher-certified, and no learner outcome is
claimed. Draft content must pass the gates in `curriculum-spec.md` and
`curriculum-contracts.md` before it becomes a visible lesson.

## Western track drafts

| Track | Draft outline (chapters → practice types) | Review gate |
|---|---|---|
| Theory (theory-01…) | 1 Notation & staff → 2 Intervals → 3 Scales & keys → 4 Chords → 5 Rhythm notation (links rhythm course) → 6 Form | Author bilingual lessons + quiz rubric; teacher sign-off |
| Sight-reading | 1 Note names on grand staff → 2 Ledger lines → 3 Key signatures → 4 Simple pieces (score practice type) | Rights-cleared scores only; verified flag false until reviewed |
| Improvisation | 1 Question–answer phrases → 2 Pentatonic patterns → 3 Chord-tone soloing → 4 Persian modes over drones | Rubric must define what a "correct" improvisation assessment measures |
| Composition | 1 Motive & repetition → 2 Call-and-response → 3 Bass + melody → 4 Form maps | No automated grading in v1; teacher/peer review only |

## Persian track drafts

- **Modal foundation**: koron/neutral steps taught with the disclosed −50 cent
  synthesis approximation (`noteToFreq`), with a documented per-instrument
  tuning reference requirement before any claim of authentic pitch.
- **Dastgah-oriented sequence (draft)**: Shur → Homayun → Segah → Chahargah →
  Mahur; each needs a named educator, source receipts and bilingual
  comprehension testing.
- **Persian rhythm/groove**: 6/8 (1·0.5·1·0.5), 5/8 groups (2+3 vs 3+2),
  textured accent patterns; the current metronome accents the first pulse
  only — grouping accents need engine support before certification.
- **Repertoire**: folk and classical pieces require rights receipts and
  edition references; unreviewed repertoire stays experimental.

## Instrument-specific tracks (prepared, not shipped)

| Instrument | Existing engine / practice contract | Track status |
|---|---|---|
| Piano | `keyboard-follow`, `score` | Shipped (36 lessons + experimental score) |
| Guitar | `fretboard` (6-string tuning), `chord-diagram` | Contract ready; content draft |
| Violin | `fretboard` (4-string tuning) | Contract ready; content draft |
| Setar / Tar | `fretboard` (4-string tuning) | Contract ready; Persian-tuning review required |
| Santur | `santur-map` | Contract ready; content draft |
| Voice | `listen-sing` + local microphone pitch check | Contract ready; pitch accuracy on real voices unverified |

New tracks plug in by registering a practice contract row and a
`renderLessonPracticeCard` case; no engine rewrite is needed.

## What would make a draft shippable

1. Named educator signs off each lesson (recorded, not fabricated).
2. Bilingual comprehension check with representative learners.
3. Rights receipts for any repertoire or score.
4. Assessment criteria defined before any automated grading is trusted.
