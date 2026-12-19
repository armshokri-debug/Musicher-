// Browser-only presentation for the platform integration (Stage 6C).
// Bilingual through the app's existing t()/escapeHtml()/toLocaleDigits
// helpers. Every entry point returns an empty string when the platform is
// unconfigured or the viewer is not signed in, so an install without an
// owner-configured identity provider renders exactly as before.

const esc = (value) => String(window.escapeHtml ? window.escapeHtml(value) : value);
const loc = (key, params) => (window.t ? window.t(key, params || {}) : key);
const digits = (value) => (window.toLocaleDigits ? window.toLocaleDigits(value) : String(value ?? ""));

const roleLabel = (roles) => {
  if ((roles || []).includes("studio-admin")) return loc("platform.roleStudioAdmin");
  if ((roles || []).includes("teacher")) return loc("platform.roleTeacher");
  return loc("platform.roleStudent");
};

const assignmentItem = (assignment) => {
  const lines = [`<div style="font-weight:700;">${esc(loc("platform.assignmentLesson", {id: digits(assignment.lessonId)}))}</div>`];
  if (assignment.title) lines.push(`<div style="font-size:0.85rem;">${esc(assignment.title)}</div>`);
  if (assignment.dueAt) lines.push(`<div style="font-size:0.8rem;color:var(--muted);">${esc(loc("platform.assignmentDue", {date: digits(String(assignment.dueAt).slice(0, 10))}))}</div>`);
  return `<div style="padding:8px 0;border-bottom:1px solid var(--muted);">${lines.join("")}</div>`;
};

export function profileHtml(ctx) {
  if (!ctx.configured) return "";
  if (ctx.switchPending) {
    return `
      <div class="m-card" style="margin-bottom:16px;display:flex;flex-direction:column;gap:10px;">
        <h2 class="serif-heading" style="font-size:1.2rem;">${esc(loc("platform.switchTitle"))}</h2>
        <p style="font-size:0.85rem;color:var(--muted);margin:0;">${esc(loc("platform.switchPrompt", {name: (ctx.claims && ctx.claims.name) || (ctx.claims && ctx.claims.sub) || ""}))}</p>
        <button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-switch-here">${esc(loc("platform.switchActivate"))}</button>
      </div>
    `;
  }
  if (ctx.consentPending) {
    return `
      <div class="m-card" style="margin-bottom:16px;display:flex;flex-direction:column;gap:10px;">
        <h2 class="serif-heading" style="font-size:1.2rem;">${esc(loc("platform.consentTitle"))}</h2>
        <p style="font-size:0.85rem;color:var(--muted);margin:0;">${esc(loc("platform.consentPrompt", {name: (ctx.claims && ctx.claims.name) || (ctx.claims && ctx.claims.sub) || ""}))}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-consent-import">${esc(loc("platform.consentImport"))}</button>
          <button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-consent-fresh">${esc(loc("platform.consentFresh"))}</button>
        </div>
        <p style="font-size:0.78rem;color:var(--muted);margin:0;">${esc(loc("platform.consentNote"))}</p>
      </div>
    `;
  }
  if (!ctx.signedIn) {
    return `
      <div class="m-card" style="margin-bottom:16px;display:flex;flex-direction:column;gap:10px;">
        <h2 class="serif-heading" style="font-size:1.2rem;">${esc(loc("platform.title"))}</h2>
        <p style="font-size:0.85rem;color:var(--muted);margin:0;">${esc(loc("platform.signInPrompt"))}</p>
        <button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-signin">${esc(loc("platform.signIn"))}</button>
      </div>
    `;
  }
  const pending = (ctx.pendingServer || []).filter((record) => record.family !== "assignment").length;
  const assignments = ctx.assignments || [];
  const parts = [`
    <div class="m-card" style="margin-bottom:16px;display:flex;flex-direction:column;gap:12px;">
      <h2 class="serif-heading" style="font-size:1.2rem;">${esc(loc("platform.title"))}</h2>
      <div>
        <div style="font-weight:700;">${esc(loc("platform.signedInAs", {name: ctx.claims.name || ctx.claims.sub}))}</div>
        <div style="font-size:0.82rem;color:var(--muted);">${esc(roleLabel(ctx.claims.roles))}</div>
      </div>
      ${ctx.syncError ? `<div style="font-size:0.8rem;color:#B3401F;">${esc(loc("platform.syncError", {reason: ctx.syncError}))}</div>` : ""}
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-sync-now">${esc(loc("platform.syncNow"))}</button>
        ${pending > 0 ? `<button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-apply">${esc(loc("platform.applyServer", {count: digits(pending)}))}</button>` : ""}
        ${(ctx.claims.roles || []).some((r) => r === "teacher" || r === "studio-admin") ? `<button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-dashboard">${esc(loc("platform.dashboard"))}</button>` : ""}
      </div>
      <div style="font-size:0.8rem;color:var(--muted);">
        ${ctx.lastSyncAt ? esc(loc("platform.lastSync", {time: digits(new Date(ctx.lastSyncAt).toISOString().slice(0, 16).replace("T", " "))})) : esc(loc("platform.syncUpToDate"))}
        ${ctx.lastSyncAt && pending > 0 ? ` · ${esc(loc("platform.syncPending", {count: digits(pending)}))}` : ""}
      </div>
      <button type="button" class="btn-pill btn-surface" style="min-height:44px;align-self:flex-start;" data-action="platform-signout">${esc(loc("platform.signOut"))}</button>
    </div>
  `];
  if (assignments.length > 0) {
    parts.push(`
      <div class="m-card" style="margin-bottom:16px;">
        <h2 class="serif-heading" style="font-size:1.1rem;">${esc(loc("platform.assignments"))}</h2>
        ${assignments.slice(-8).reverse().map(assignmentItem).join("")}
      </div>
    `);
  }
  return parts.join("");
}

export function dashboardHtml() {
  return `
    <div class="mobile-shell">
      <header class="mobile-topbar">
        <button type="button" class="lang-switch-pill" style="min-height:44px;padding:6px 12px;" data-action="platform-back">‹</button>
        <div class="brand-logo">MUSICHER</div>
        <button type="button" class="lang-switch-pill" style="min-height:44px;padding:6px 12px;font-size:0.78rem;" data-action="toggle-lang">${esc(loc("nav.langToggle"))}</button>
      </header>
      <main class="screen-body">
        <div class="centered-800-container">
          <h1 class="serif-heading" style="font-size:clamp(1.6rem, 2.4vw, 2.05rem);margin-bottom:14px;">${esc(loc("platform.dashboardTitle"))}</h1>
          <div id="musicher-dashboard-body" style="display:flex;flex-direction:column;gap:16px;">
            <p style="font-size:0.85rem;color:var(--muted);">${esc(loc("platform.loading"))}</p>
          </div>
        </div>
      </main>
    </div>
  `;
}

const competencyBadges = (learner, graph) => {
  const progressByCourse = {};
  for (const key of learner.completedKeys || []) {
    const tail = String(key).replace(/^completed:/, "");
    const sep = tail.indexOf(":");
    const course = tail.slice(0, sep);
    const lesson = Number(tail.slice(sep + 1));
    (progressByCourse[course] = progressByCourse[course] || {completedLessons: []}).completedLessons.push(lesson);
  }
  const reviews = {};
  for (const review of learner.reviewData || []) {
    // The assessment carries its actual recorded day; the recency rule in
    // the competency computation evaluates that real date, never today.
    const assessment = review.lastAssessment && typeof review.lastAssessment === "object"
      ? review.lastAssessment
      : (Number.isFinite(review.lastAssessmentPct) && typeof review.lastAssessmentDay === "string" ? {pct: review.lastAssessmentPct, day: review.lastAssessmentDay} : null);
    reviews[review.courseKey] = {lastAssessment: assessment};
  }
  try {
    const today = new Date().toISOString().slice(0, 10);
    return window.skillCompetency(graph, progressByCourse, reviews, today)
      .filter((entry) => entry.level !== "none")
      .map((entry) => `<span class="badge-saffron" style="font-size:0.72rem;padding:3px 8px;">${esc(entry.level)} · ${esc(entry.courseId)} ${digits(entry.doneCount)}/${digits(entry.total)}</span>`)
      .join(" ");
  } catch (err) {
    return "";
  }
};

export function fillDashboardBody(el, ctx) {
  if (!el) return;
  if (ctx.error === "forbidden") {
    el.innerHTML = `<div class="m-card" style="color:#B3401F;">${esc(loc("platform.accessDenied"))}</div>`;
    return;
  }
  if (ctx.error) {
    el.innerHTML = `<div class="m-card" style="color:#B3401F;">${esc(loc("platform.syncError", {reason: ctx.error}))}</div>`;
    return;
  }
  const learnerRows = (ctx.learners || []).map((learner) => `
    <tr>
      <td style="padding:8px 6px;font-weight:700;">${esc(learner.name)}</td>
      <td style="padding:8px 6px;">${digits((learner.completedKeys || []).length)}</td>
      <td style="padding:8px 6px;">${learner.lastAssessmentPct == null ? "—" : digits(learner.lastAssessmentPct) + "%"}</td>
      <td style="padding:8px 6px;">${competencyBadges(learner, ctx.graph)}</td>
      <td style="padding:8px 6px;">${(learner.reviewData || []).filter((r) => r.lastAssessmentDay).map((r) => digits(r.lastAssessmentDay)).join(", ") || "—"}</td>
    </tr>
  `).join("");
  const assignmentRows = (ctx.assignments || []).map((assignment) => `
    <div style="padding:8px 0;border-bottom:1px solid var(--muted);display:flex;gap:10px;flex-wrap:wrap;">
      <span style="font-weight:700;">${esc((ctx.learnerNames || {})[assignment.learner] || assignment.learner)}</span>
      <span>${esc(loc("platform.assignmentLesson", {id: digits(assignment.lessonId)}))}</span>
      ${assignment.title ? `<span style="color:var(--muted);">${esc(assignment.title)}</span>` : ""}
      ${assignment.dueAt ? `<span style="color:var(--muted);">${esc(loc("platform.assignmentDue", {date: digits(String(assignment.dueAt).slice(0, 10))}))}</span>` : ""}
    </div>
  `).join("");
  const learnerOptions = (ctx.learners || []).map((learner) => `<option value="${esc(learner.sub)}">${esc(learner.name)}</option>`).join("");
  el.innerHTML = `
    <div class="m-card">
      <h2 class="serif-heading" style="font-size:1.15rem;">${esc(loc("platform.students"))}</h2>
      ${ctx.learners && ctx.learners.length > 0 ? `
        <table style="width:100%;border-collapse:collapse;font-size:0.85rem;">
          <thead><tr>
            <th style="text-align:start;padding:6px;">${esc(loc("platform.learner"))}</th>
            <th style="text-align:start;padding:6px;">${esc(loc("platform.completed"))}</th>
            <th style="text-align:start;padding:6px;">${esc(loc("platform.lastAssessment"))}</th>
            <th style="text-align:start;padding:6px;">${esc(loc("platform.competency"))}</th>
            <th style="text-align:start;padding:6px;">${esc(loc("platform.assessmentDate"))}</th>
          </tr></thead>
          <tbody>${learnerRows}</tbody>
        </table>` : `<p style="font-size:0.85rem;color:var(--muted);">${esc(loc("platform.noLearners"))}</p>`}
    </div>
    <div class="m-card">
      <h2 class="serif-heading" style="font-size:1.15rem;">${esc(loc("platform.assignments"))}</h2>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px;">
        <select id="platform-learner" class="m-input" style="min-height:44px;padding:6px 10px;">${learnerOptions}</select>
        <input id="platform-lesson" class="m-input" type="number" min="1" inputmode="numeric" style="min-height:44px;width:90px;padding:6px 10px;" placeholder="${esc(loc("platform.lesson"))}" />
        <button type="button" class="btn-pill btn-surface" style="min-height:44px;" data-action="platform-assign">${esc(loc("platform.assign"))}</button>
      </div>
      ${assignmentRows || `<p style="font-size:0.85rem;color:var(--muted);">${esc(loc("platform.noAssignments"))}</p>`}
    </div>
  `;
}
