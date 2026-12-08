/**
 * Human-like reading and browsing cadence for Xiaohongshu lead discovery.
 * Dwell times use a two-draw triangular jitter so pauses cluster near the
 * middle of each window and never leave [min, max].
 */

const BODY_SCROLL_RATIO = Object.freeze([0.35, 0.85]);
const COMMENT_SCROLL_RATIO = Object.freeze([0.45, 0.9]);
const BODY_SHORT_CHARS = 120;
const BODY_MEDIUM_CHARS = 400;
const COMMENTS_PER_SCROLL_STEP = 4;
const MAX_IMAGE_SWIPES = 3;

const PROFILE_FIELDS = Object.freeze([
  ["cardSkimMs", "range"],
  ["noteOpenSettleMs", "range"],
  ["bodyReadBaseMs", "range"],
  ["bodyReadMsPerChar", "range"],
  ["bodyReadExtraMaxMs", "ms"],
  ["imageSwipeDelayMs", "range"],
  ["commentScrollStepMs", "range"],
  ["commentScrollSteps", "count"],
  ["commentExpandDelayMs", "range"],
  ["afterClosePauseMs", "range"],
  ["feedScrollPauseMs", "range"],
  ["feedScrollRatio", "range"],
  ["keywordSwitchPauseMs", "range"],
  ["microBreakEveryNotes", "count"],
  ["microBreakMs", "range"],
]);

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

function finiteNonNegative(value) {
  const n = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isFinite(n)) return null;
  return Math.max(0, n);
}

function orderedPair(lo, hi) {
  return lo <= hi ? [lo, hi] : [hi, lo];
}

function fallbackPair(fallback) {
  const source = Array.isArray(fallback) ? fallback : [fallback, fallback];
  const lo = finiteNonNegative(source[0]) ?? 0;
  const hi = finiteNonNegative(source.length > 1 ? source[1] : source[0]) ?? lo;
  return orderedPair(lo, hi);
}

function clampRange(value, fallback) {
  const [fallbackMin, fallbackMax] = fallbackPair(fallback);
  if (!Array.isArray(value)) {
    const scalar = finiteNonNegative(value);
    if (scalar == null) return Object.freeze([fallbackMin, fallbackMax]);
    return Object.freeze([scalar, scalar]);
  }
  if (value.length === 0) return Object.freeze([fallbackMin, fallbackMax]);
  const lo = finiteNonNegative(value[0]);
  const hi = value.length > 1 ? finiteNonNegative(value[1]) : lo;
  if (lo == null && hi == null) return Object.freeze([fallbackMin, fallbackMax]);
  const [min, max] = orderedPair(lo ?? 0, hi ?? (lo ?? 0));
  return Object.freeze([min, max]);
}

function clampCountRange(value, fallback) {
  const [lo, hi] = clampRange(value, fallback);
  const [min, max] = orderedPair(Math.max(0, Math.round(lo)), Math.max(0, Math.round(hi)));
  return Object.freeze([min, max]);
}

function clampMs(value, fallback) {
  const fb = finiteNonNegative(fallback) ?? 0;
  if (Array.isArray(value)) return Math.round(clampRange(value, [fb, fb])[1]);
  const n = finiteNonNegative(value);
  return Math.round(n == null ? fb : n);
}

function freezeProfile(profile) {
  for (const value of Object.values(profile)) {
    if (Array.isArray(value)) Object.freeze(value);
  }
  return Object.freeze(profile);
}

function isCanonicalProfile(input) {
  return input === XHS_PACING_PROFILES.relaxed
    || input === XHS_PACING_PROFILES.standard
    || input === XHS_PACING_PROFILES.fast;
}

export function normalizePacingProfile(input = "standard") {
  if (typeof input === "string") {
    return XHS_PACING_PROFILES[input.trim()] || XHS_PACING_PROFILES.standard;
  }
  if (input == null || typeof input !== "object" || Array.isArray(input)) {
    return XHS_PACING_PROFILES.standard;
  }
  if (isCanonicalProfile(input)) return input;

  const requestedId = typeof input.id === "string" ? input.id.trim() : "";
  const base = XHS_PACING_PROFILES[requestedId] || XHS_PACING_PROFILES.standard;
  const label = typeof input.label === "string" && input.label.trim()
    ? input.label.trim()
    : base.label;
  const profile = { id: requestedId || base.id, label };
  for (const [field, kind] of PROFILE_FIELDS) {
    const source = Object.hasOwn(input, field) ? input[field] : base[field];
    if (kind === "ms") profile[field] = clampMs(source, base[field]);
    else if (kind === "count") profile[field] = clampCountRange(source, base[field]);
    else profile[field] = clampRange(source, base[field]);
  }
  return freezeProfile(profile);
}

function resolveRandom(random) {
  return typeof random === "function" ? random : Math.random;
}

function unitInterval(random) {
  const roll = Number(random());
  if (!Number.isFinite(roll) || roll <= 0) return 0;
  if (roll >= 1) return 1;
  return roll;
}

/** Average of two uniform draws: triangular on [0, 1], mode at 0.5. */
function triangularUnit(random) {
  return (unitInterval(random) + unitInterval(random)) / 2;
}

function boundsOf(range) {
  if (Array.isArray(range)) {
    const lo = finiteNonNegative(range[0]);
    const hi = range.length > 1 ? finiteNonNegative(range[1]) : lo;
    if (lo == null && hi == null) return [0, 0];
    return orderedPair(lo ?? 0, hi ?? (lo ?? 0));
  }
  const only = finiteNonNegative(range);
  return only == null ? [0, 0] : [only, only];
}

export function sampleDurationMs(range, random = Math.random) {
  const [min, max] = boundsOf(range);
  if (!(max > min)) return min;
  const u = triangularUnit(resolveRandom(random));
  const rounded = Math.round(min + u * (max - min));
  return Math.min(max, Math.max(min, rounded));
}

export function sampleRatio(range, random = Math.random) {
  const [min, max] = boundsOf(range);
  const value = max > min
    ? min + triangularUnit(resolveRandom(random)) * (max - min)
    : min;
  const rounded = Math.round(value * 100) / 100;
  if (rounded >= min && rounded <= max) return rounded;
  const down = Math.floor(value * 100) / 100;
  if (down >= min && down <= max) return down;
  const up = Math.ceil(value * 100) / 100;
  if (up >= min && up <= max) return up;
  return Math.min(max, Math.max(min, value));
}

function sampleIntInclusive(min, max, random) {
  const lo = Math.max(0, Math.round(Number.isFinite(min) ? min : 0));
  const hi = Math.max(lo, Math.round(Number.isFinite(max) ? max : lo));
  if (hi === lo) return lo;
  const u = triangularUnit(random);
  return lo + Math.round(u * (hi - lo));
}

function asText(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asCount(value) {
  const n = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function charCountOf(meta) {
  return asText(meta.title).length + asText(meta.content).length;
}

function bodyStepCount(charCount) {
  if (charCount < BODY_SHORT_CHARS) return 1;
  if (charCount <= BODY_MEDIUM_CHARS) return 2;
  return 3;
}

function splitDwellMs(total, parts, random) {
  const whole = Math.max(0, Math.round(total));
  const count = Math.max(1, parts);
  if (count === 1) return [whole];
  const weights = [];
  let weightSum = 0;
  for (let i = 0; i < count; i += 1) {
    const weight = 1 + triangularUnit(random);
    weights.push(weight);
    weightSum += weight;
  }
  const shares = weights.map(weight => Math.floor((whole * weight) / weightSum));
  let assigned = shares.reduce((sum, n) => sum + n, 0);
  let cursor = 0;
  while (assigned > whole && cursor < count * (whole + 2)) {
    const index = cursor % count;
    if (shares[index] > 0) {
      shares[index] -= 1;
      assigned -= 1;
    }
    cursor += 1;
  }
  while (assigned < whole) {
    shares[cursor % count] += 1;
    assigned += 1;
    cursor += 1;
  }
  return shares;
}

function planScrollSteps(dwells, ratioRange, random) {
  const steps = dwells.map(dwellMs => ({
    ratio: sampleRatio(ratioRange, random),
    dwellMs,
  }));
  steps.sort((a, b) => a.ratio - b.ratio);
  return steps;
}

function planImageSwipes(imageCount, profile, random) {
  const images = asCount(imageCount);
  if (images <= 1) return [];
  const maxSwipes = Math.min(MAX_IMAGE_SWIPES, images - 1);
  const swipes = sampleIntInclusive(1, maxSwipes, random);
  const steps = [];
  for (let index = 1; index <= swipes; index += 1) {
    steps.push({
      index,
      delayMs: sampleDurationMs(profile.imageSwipeDelayMs, random),
    });
  }
  return steps;
}

function commentStepCount(meta, profile, random) {
  const signal = Math.max(asCount(meta.commentCount), asCount(meta.commentsLoaded));
  if (signal <= 0) return 0;
  const [minSteps, maxSteps] = profile.commentScrollSteps;
  const lo = Math.max(1, Math.round(minSteps));
  const hi = Math.max(lo, Math.round(maxSteps));
  const scaled = Math.max(1, Math.ceil(signal / COMMENTS_PER_SCROLL_STEP));
  const upper = Math.min(hi, Math.max(lo, scaled));
  return sampleIntInclusive(lo, upper, random);
}

function sumBy(items, key) {
  let total = 0;
  for (const item of items) total += item[key];
  return total;
}

export function estimateArticleReadPlan(meta = {}, profileInput = "standard", random = Math.random) {
  const profile = normalizePacingProfile(profileInput);
  const source = meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
  const roll = resolveRandom(random);
  const charCount = charCountOf(source);
  const openGlanceMs = sampleDurationMs(profile.noteOpenSettleMs, roll);
  const imageSwipes = planImageSwipes(source.imageCount, profile, roll);
  const perChar = sampleDurationMs(profile.bodyReadMsPerChar, roll);
  const base = sampleDurationMs(profile.bodyReadBaseMs, roll);
  const bodyDwell = base + Math.min(profile.bodyReadExtraMaxMs, charCount * perChar);
  const bodyScrollSteps = planScrollSteps(
    splitDwellMs(bodyDwell, bodyStepCount(charCount), roll),
    BODY_SCROLL_RATIO,
    roll,
  );
  const commentSteps = commentStepCount(source, profile, roll);
  const commentDwells = [];
  for (let i = 0; i < commentSteps; i += 1) {
    commentDwells.push(sampleDurationMs(profile.commentScrollStepMs, roll));
  }
  const commentScrollSteps = planScrollSteps(commentDwells, COMMENT_SCROLL_RATIO, roll);
  const expandComments = Boolean(source.hasMoreComments);
  const expandDelayMs = expandComments
    ? sampleDurationMs(profile.commentExpandDelayMs, roll)
    : 0;
  const closePauseMs = sampleDurationMs(profile.afterClosePauseMs, roll);
  const totalEstimatedMs = openGlanceMs
    + sumBy(imageSwipes, "delayMs")
    + sumBy(bodyScrollSteps, "dwellMs")
    + sumBy(commentScrollSteps, "dwellMs")
    + expandDelayMs
    + closePauseMs;
  return {
    openGlanceMs,
    imageSwipes,
    bodyScrollSteps,
    commentScrollSteps,
    expandComments,
    expandDelayMs,
    closePauseMs,
    totalEstimatedMs,
  };
}

function nextBreakInterval(profile, random) {
  const [minNotes, maxNotes] = profile.microBreakEveryNotes;
  return Math.max(1, sampleIntInclusive(minNotes, maxNotes, random));
}

export function createBrowsingRhythm(options = {}) {
  const source = options && typeof options === "object" ? options : {};
  const spec = normalizePacingProfile(source.profile ?? "standard");
  const random = resolveRandom(source.random);
  let notesRead = 0;
  let microBreaksTaken = 0;
  let notesUntilBreak = nextBreakInterval(spec, random);

  return {
    profile: spec,
    get notesRead() {
      return notesRead;
    },
    nextCardSkimMs() {
      return sampleDurationMs(spec.cardSkimMs, random);
    },
    nextFeedScroll() {
      return {
        pauseMs: sampleDurationMs(spec.feedScrollPauseMs, random),
        scrollRatio: sampleRatio(spec.feedScrollRatio, random),
      };
    },
    nextKeywordSwitchMs() {
      return sampleDurationMs(spec.keywordSwitchPauseMs, random);
    },
    planNoteReading(meta) {
      return estimateArticleReadPlan(meta, spec, random);
    },
    onNoteFinished() {
      notesRead += 1;
      notesUntilBreak -= 1;
      const afterCloseMs = sampleDurationMs(spec.afterClosePauseMs, random);
      let tookMicroBreak = false;
      let microBreakMs = 0;
      if (notesUntilBreak <= 0) {
        tookMicroBreak = true;
        microBreakMs = sampleDurationMs(spec.microBreakMs, random);
        if (microBreakMs <= 0) microBreakMs = 1;
        microBreaksTaken += 1;
        notesUntilBreak = nextBreakInterval(spec, random);
      }
      return { afterCloseMs, microBreakMs, tookMicroBreak, notesRead };
    },
    getStats() {
      return { profile: spec, notesRead, microBreaksTaken };
    },
  };
}
