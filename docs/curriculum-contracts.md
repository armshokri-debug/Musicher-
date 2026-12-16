# MUSICHER curriculum practice contracts (candidate)

Versioned contracts for lesson `practice` objects. They let new courses
(Persian modes, theory, improvisation, composition, further instruments) plug
into the existing dispatch (`getPracticeType` + `renderLessonPracticeCard`)
without rewrites. Enforced by `tests/curriculum.test.mjs` for every shipped
lesson of every ready course.

## Schema

- `schemaVersion: 1` (this document). Lesson files do not carry a version
  field yet; the contract table itself is the versioned source of truth.
- Unknown extra fields are allowed (forward compatibility). An unknown
  `practice.type` — or a practice object with neither a known type nor a
  `notes` array — fails validation.
- Absent `practice` is valid (some lessons are reading-only).

## Contracts in production

| type | required | optional | engine |
|---|---|---|---|
| `keyboard-follow` | `notes: string[]` note names | `type`, `mode`, `tempo`, `hand` | on-screen/MIDI/computer-key sequence |
| `score` | `file: content/scores/*.musicxml` | `type`, `scoreId`, `tempo`, `verified` | OpenSheetMusicDisplay player |
| `listen-sing` | `notes: string[]` | `type`, `tempo` | guide tone + optional local microphone pitch check |
| `ear-choice` | `mode: non-empty` | `type`, `rounds`, `subModes` | randomized generator + audio-clock gating |
| `rhythm-tap` | `meter`, `tempo`, `pattern` | `type` | presentation-clock tap grader |

Note names follow `^[A-G](#|b)?k?\d$` (koron is a `k` suffix emulating −50
cents; disclosed as an approximation in the roadmap).

## Reserved for future courses

`timer`, `fretboard`, `chord-diagram`, `santur-map` already exist in the app
for hidden courses. When those courses ship, register them here with required
fields and add content fixtures.

## Adding a new practice type

1. Add the contract row (required/optional fields).
2. Add a `case` in `getPracticeType`/`renderLessonPracticeCard` dispatch.
3. Add engine tests and at least one content fixture on a ready course.
4. Keep completion semantics explicit: what counts as practice completion,
   what evidence is recorded, and what is *not* claimed.
