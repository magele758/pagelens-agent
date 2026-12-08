/**
 * Human-like reading and browsing cadence engine for Xiaohongshu lead discovery.
 * Wave 0 contract stub — full implementation owned by subtask `xhs-human-pacing`.
 */

export const XHS_PACING_PROFILES = Object.freeze({
  relaxed: Object.freeze({
    id: "relaxed",
    label: "深度慢读（更稳）",
    cardSkimMs: Object.freeze([2000, 4200]),
    noteOpenSettleMs: Object.freeze([3200, 6500]),
    bodyReadBaseMs: Object.freeze([3000, 5500]),
    bodyReadMsPerChar: Object.freeze([12, 22]),
    bodyReadExtraMaxMs: 12000,
    imageSwipeDelayMs: Object.freeze([2000, 4200]),
    commentScrollStepMs: Object.freeze([2500, 5500]),
    commentScrollSteps: Object.freeze([2, 3]),
    commentExpandDelayMs: Object.freeze([1800, 3800]),
    afterClosePauseMs: Object.freeze([3000, 6800]),
    feedScrollPauseMs: Object.freeze([3500, 7200]),
    feedScrollRatio: Object.freeze([0.45, 0.8]),
    keywordSwitchPauseMs: Object.freeze([5500, 11000]),
    microBreakEveryNotes: Object.freeze([2, 3]),
    microBreakMs: Object.freeze([10000, 19000]),
  }),
  standard: Object.freeze({
    id: "standard",
    label: "标准拟人（推荐）",
    cardSkimMs: Object.freeze([1200, 2800]),
    noteOpenSettleMs: Object.freeze([2200, 4600]),
    bodyReadBaseMs: Object.freeze([2000, 3800]),
    bodyReadMsPerChar: Object.freeze([8, 15]),
    bodyReadExtraMaxMs: 8000,
    imageSwipeDelayMs: Object.freeze([1400, 3200]),
    commentScrollStepMs: Object.freeze([1800, 4200]),
    commentScrollSteps: Object.freeze([1, 3]),
    commentExpandDelayMs: Object.freeze([1200, 2800]),
    afterClosePauseMs: Object.freeze([2000, 4800]),
    feedScrollPauseMs: Object.freeze([2400, 5200]),
    feedScrollRatio: Object.freeze([0.55, 0.92]),
    keywordSwitchPauseMs: Object.freeze([4000, 8200]),
    microBreakEveryNotes: Object.freeze([3, 4]),
    microBreakMs: Object.freeze([6500, 13500]),
  }),
  fast: Object.freeze({
    id: "fast",
    label: "快速浏览",
    cardSkimMs: Object.freeze([800, 1800]),
    noteOpenSettleMs: Object.freeze([1300, 2800]),
    bodyReadBaseMs: Object.freeze([1200, 2400]),
    bodyReadMsPerChar: Object.freeze([5, 10]),
    bodyReadExtraMaxMs: 4500,
    imageSwipeDelayMs: Object.freeze([900, 2000]),
    commentScrollStepMs: Object.freeze([1100, 2500]),
    commentScrollSteps: Object.freeze([1, 2]),
    commentExpandDelayMs: Object.freeze([800, 1800]),
    afterClosePauseMs: Object.freeze([1200, 2800]),
    feedScrollPauseMs: Object.freeze([1500, 3200]),
    feedScrollRatio: Object.freeze([0.6, 0.95]),
    keywordSwitchPauseMs: Object.freeze([2500, 5000]),
    microBreakEveryNotes: Object.freeze([4, 5]),
    microBreakMs: Object.freeze([4000, 8000]),
  }),
});

export function normalizePacingProfile(input = "standard") {
  if (typeof input === "string" && XHS_PACING_PROFILES[input]) return XHS_PACING_PROFILES[input];
  if (input && typeof input === "object") {
    const base = XHS_PACING_PROFILES[input.id] || XHS_PACING_PROFILES.standard;
    return { ...base, ...input };
  }
  return XHS_PACING_PROFILES.standard;
}

export function sampleDurationMs(range, random = Math.random) {
  const [rawMin, rawMax] = Array.isArray(range) ? range : [range, range];
  const min = Math.max(0, Number(rawMin) || 0);
  const max = Math.max(min, Number(rawMax) || min);
  const u = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.round(min + u * (max - min));
}

export function estimateArticleReadPlan(meta = {}, profileInput = "standard", random = Math.random) {
  const profile = normalizePacingProfile(profileInput);
  const openGlanceMs = sampleDurationMs(profile.noteOpenSettleMs, random);
  const closePauseMs = sampleDurationMs(profile.afterClosePauseMs, random);
  return {
    openGlanceMs,
    imageSwipes: [],
    bodyScrollSteps: [{ ratio: 0.65, dwellMs: sampleDurationMs(profile.bodyReadBaseMs, random) }],
    commentScrollSteps: [{ ratio: 0.7, dwellMs: sampleDurationMs(profile.commentScrollStepMs, random) }],
    expandComments: Boolean(meta?.hasMoreComments),
    expandDelayMs: sampleDurationMs(profile.commentExpandDelayMs, random),
    closePauseMs,
    totalEstimatedMs: openGlanceMs + closePauseMs,
  };
}

export function createBrowsingRhythm({ profile = "standard", random = Math.random } = {}) {
  const spec = normalizePacingProfile(profile);
  let notesRead = 0;
  return {
    profile: spec,
    get notesRead() { return notesRead; },
    nextCardSkimMs: () => sampleDurationMs(spec.cardSkimMs, random),
    nextFeedScroll: () => ({
      pauseMs: sampleDurationMs(spec.feedScrollPauseMs, random),
      scrollRatio: 0.75,
    }),
    nextKeywordSwitchMs: () => sampleDurationMs(spec.keywordSwitchPauseMs, random),
    planNoteReading: (meta) => estimateArticleReadPlan(meta, spec, random),
    onNoteFinished: () => {
      notesRead += 1;
      return {
        afterCloseMs: sampleDurationMs(spec.afterClosePauseMs, random),
        microBreakMs: 0,
        tookMicroBreak: false,
      };
    },
  };
}
