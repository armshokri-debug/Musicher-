// Reads the documented local progress stores and represents them as
// per-record families for synchronization. The local stores and their
// guards stay untouched: this module only reads, and applyRecords() writes
// through the same JSON shapes the app already persists.
const STORE_KEYS = {
  state: "musicher_app_state_v3",
  habit: "musicher_habit",
  score: "musicher_score_progress"
};

export function createJournal(storage, deviceIdOrFactory) {
  const deviceIdOf = typeof deviceIdOrFactory === "function" ? deviceIdOrFactory : () => deviceIdOrFactory;
  const readJson = (name) => {
    try {
      const raw = storage.getItem(name);
      return raw ? JSON.parse(raw) : {};
    } catch (err) {
      return {};
    }
  };

  const localRecords = (now) => {
    const state = readJson(STORE_KEYS.state);
    const habit = readJson(STORE_KEYS.habit);
    const score = readJson(STORE_KEYS.score);
    const records = {};
    const deviceId = deviceIdOf();
    const add = (key, family, data, deleted = false) => {
      records[key] = {key, family, rev: {updatedAt: now, deviceId}, data, deleted};
    };
    const progress = state.courseProgress || {};
    for (const course of Object.keys(progress)) {
      for (const lesson of progress[course] && progress[course].completedLessons || []) {
        add(`completed:${course}:${lesson}`, "completed", {done: true});
      }
    }
    for (const [courseKey, review] of Object.entries(habit.reviews || {})) {
      if (!review || typeof review !== "object") continue;
      add(`review:${courseKey}`, "review", {
        lastReviewed: review.lastReviewed ?? null,
        intervalIdx: Number.isInteger(review.intervalIdx) ? review.intervalIdx : 0,
        lastOutcome: review.lastOutcome ?? null,
        questionIndex: Number.isInteger(review.questionIndex) ? review.questionIndex : null,
        lastAssessmentPct: review.lastAssessment && Number.isFinite(review.lastAssessment.pct) ? review.lastAssessment.pct : null,
        lastAssessmentDay: review.lastAssessment && typeof review.lastAssessment.day === "string" ? review.lastAssessment.day : null,
        lastAssessment: review.lastAssessment && typeof review.lastAssessment === "object" ? review.lastAssessment : null
      });
    }
    for (const [lessonId, entry] of Object.entries(score)) {
      if (!entry || typeof entry !== "object") continue;
      add(`score:${lessonId}`, "score", {
        bestTest: Number(entry.bestTest) || 0,
        stepsDone: Array.isArray(entry.stepsDone) ? entry.stepsDone : [],
        lastPlayed: entry.lastPlayed ?? ""
      });
    }
    for (const field of ["lang", "theme", "dailyGoal", "userName", "reminderTime"]) {
      if (state[field] !== undefined && state[field] !== null) {
        add(`setting:${field}`, "setting", {value: state[field]});
      }
    }
    return records;
  };

  return {
    deviceId: deviceIdOf,
    localRecords,
    // Applies pulled server records into the local stores. Pulled records
    // are authoritative (the ledger already resolved them with the family
    // policies, and sync() pushes local changes before pulling), except
    // settings, which are device preferences: the local device wins.
    // Tombstones remove entries.
    applyRecords(records, now) {
      const state = readJson(STORE_KEYS.state);
      const habit = readJson(STORE_KEYS.habit);
      const score = readJson(STORE_KEYS.score);
      state.courseProgress = state.courseProgress || {};
      state.completedLessons = Array.isArray(state.completedLessons) ? state.completedLessons : [];
      habit.reviews = habit.reviews || {};
      let applied = 0;
      for (const record of Object.values(records || {})) {
        if (!record || typeof record !== "object" || !record.key || !record.family) continue;
        const separator = record.key.indexOf(":");
        const family = record.family;
        const tail = record.key.slice(separator + 1);
        if (family === "setting") continue; // device preference: local wins
        applied += 1;
        if (family === "completed") {
          const courseSeparator = tail.indexOf(":");
          const course = tail.slice(0, courseSeparator);
          const lesson = Number(tail.slice(courseSeparator + 1));
          const courseEntry = state.courseProgress[course] = state.courseProgress[course] || {completedLessons: []};
          courseEntry.completedLessons = (courseEntry.completedLessons || []).filter((id) => id !== lesson);
          if (!record.deleted) courseEntry.completedLessons.push(lesson);
          if (course === "piano") {
            state.completedLessons = state.completedLessons.filter((id) => id !== lesson);
            if (!record.deleted) state.completedLessons.push(lesson);
          }
        } else if (family === "review") {
          if (record.deleted) delete habit.reviews[tail];
          else habit.reviews[tail] = {...(habit.reviews[tail] || {}), ...(record.data || {})};
        } else if (family === "score") {
          if (record.deleted) delete score[tail];
          else score[tail] = {
            bestTest: (record.data || {}).bestTest || 0,
            stepsDone: (record.data || {}).stepsDone || [],
            lastPlayed: (record.data || {}).lastPlayed || ""
          };
        }
      }
      storage.setItem(STORE_KEYS.state, JSON.stringify(state));
      storage.setItem(STORE_KEYS.habit, JSON.stringify(habit));
      storage.setItem(STORE_KEYS.score, JSON.stringify(score));
      return {applied};
    }
  };
}
