import assert from "node:assert/strict";
import test from "node:test";
import {
  XHS_PACING_PROFILES,
  createBrowsingRhythm,
  estimateArticleReadPlan,
  normalizePacingProfile,
  sampleDurationMs,
  sampleRatio,
} from "../human-pacing.js";

const PROFILES = ["relaxed", "standard", "fast"];
const RANGE_FIELDS = [
  "cardSkimMs",
  "noteOpenSettleMs",
  "bodyReadBaseMs",
  "bodyReadMsPerChar",
  "imageSwipeDelayMs",
  "commentScrollStepMs",
  "commentScrollSteps",
  "commentExpandDelayMs",
  "afterClosePauseMs",
  "feedScrollPauseMs",
  "feedScrollRatio",
  "keywordSwitchPauseMs",
  "microBreakEveryNotes",
  "microBreakMs",
];
const DURATION_FIELDS = [
  "cardSkimMs",
  "noteOpenSettleMs",
  "bodyReadBaseMs",
  "bodyReadMsPerChar",
  "imageSwipeDelayMs",
  "commentScrollStepMs",
  "commentExpandDelayMs",
  "afterClosePauseMs",
  "feedScrollPauseMs",
  "keywordSwitchPauseMs",
  "microBreakMs",
];
const LABELS = {
  relaxed: "深度慢读（更稳）",
  standard: "标准拟人（推荐）",
  fast: "快速浏览",
};

function constant(value) {
  return () => value;
}

function scripted(values, tail) {
  let index = 0;
  return () => {
    if (index < values.length) {
      const value = values[index];
      index += 1;
      return value;
    }
    return tail;
  };
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function endpoint(range, end) {
  return end === 0 ? range[0] : range[1];
}

function expectedBodyDwell(profile, charCount, end) {
  const perChar = endpoint(profile.bodyReadMsPerChar, end);
  const base = endpoint(profile.bodyReadBaseMs, end);
  return base + Math.min(profile.bodyReadExtraMaxMs, charCount * perChar);
}

function evenSplit(total, parts) {
  const shares = Array(parts).fill(Math.floor(total / parts));
  let assigned = shares.reduce((sum, n) => sum + n, 0);
  let cursor = 0;
  while (assigned < total) {
    shares[cursor % parts] += 1;
    assigned += 1;
    cursor += 1;
  }
  return shares;
}

function bodyStepsFor(charCount) {
  if (charCount < 120) return 1;
  if (charCount <= 400) return 2;
  return 3;
}

function commentStepsFor(signal, profile, end) {
  if (signal <= 0) return 0;
  const lo = profile.commentScrollSteps[0];
  const hi = profile.commentScrollSteps[1];
  const upper = Math.min(hi, Math.max(lo, Math.ceil(signal / 4)));
  return end === 0 ? lo : upper;
}

function assertRangePair(range) {
  assert.ok(Array.isArray(range) && range.length === 2);
  assert.ok(range[0] >= 0 && range[1] >= range[0]);
  assert.equal(Object.isFrozen(range), true);
}

function assertPlanSums(plan) {
  const total = plan.openGlanceMs
    + plan.imageSwipes.reduce((sum, step) => sum + step.delayMs, 0)
    + plan.bodyScrollSteps.reduce((sum, step) => sum + step.dwellMs, 0)
    + plan.commentScrollSteps.reduce((sum, step) => sum + step.dwellMs, 0)
    + plan.expandDelayMs
    + plan.closePauseMs;
  assert.equal(plan.totalEstimatedMs, total);
}

function assertSortedRatios(steps, min, max) {
  assert.ok(steps.length > 0);
  for (let i = 0; i < steps.length; i += 1) {
    assert.ok(steps[i].ratio >= min && steps[i].ratio <= max);
    assert.equal(steps[i].ratio, Math.round(steps[i].ratio * 100) / 100);
    assert.equal(Number.isInteger(steps[i].dwellMs), true);
    assert.ok(steps[i].dwellMs >= 0);
    if (i > 0) assert.ok(steps[i].ratio >= steps[i - 1].ratio);
  }
}

test("三种节奏档位深冻结，标签与区间有序", () => {
  assert.equal(Object.isFrozen(XHS_PACING_PROFILES), true);
  assert.deepEqual(Object.keys(XHS_PACING_PROFILES), PROFILES);
  for (const id of PROFILES) {
    const profile = XHS_PACING_PROFILES[id];
    assert.equal(Object.isFrozen(profile), true);
    assert.equal(profile.id, id);
    assert.equal(profile.label, LABELS[id]);
    assert.equal(typeof profile.bodyReadExtraMaxMs, "number");
    assert.ok(profile.bodyReadExtraMaxMs > 0);
    for (const field of RANGE_FIELDS) assertRangePair(profile[field]);
    assert.throws(() => {
      profile.label = "changed";
    }, TypeError);
    assert.throws(() => {
      profile.cardSkimMs[0] = 1;
    }, TypeError);
  }
  const [relaxed, standard, fast] = PROFILES.map(id => XHS_PACING_PROFILES[id]);
  assert.ok(relaxed.bodyReadExtraMaxMs > standard.bodyReadExtraMaxMs);
  assert.ok(standard.bodyReadExtraMaxMs > fast.bodyReadExtraMaxMs);
  for (const field of DURATION_FIELDS) {
    assert.ok(fast[field][0] <= standard[field][0]);
    assert.ok(standard[field][0] <= relaxed[field][0]);
    assert.ok(fast[field][1] <= standard[field][1]);
    assert.ok(standard[field][1] <= relaxed[field][1]);
  }
  assert.ok(fast.microBreakEveryNotes[0] >= standard.microBreakEveryNotes[0]);
  assert.ok(standard.microBreakEveryNotes[0] >= relaxed.microBreakEveryNotes[0]);
});

test("normalizePacingProfile 解析档位并钳制非法覆盖", () => {
  assert.equal(normalizePacingProfile(), XHS_PACING_PROFILES.standard);
  assert.equal(normalizePacingProfile(undefined), XHS_PACING_PROFILES.standard);
  assert.equal(normalizePacingProfile(null), XHS_PACING_PROFILES.standard);
  assert.equal(normalizePacingProfile(""), XHS_PACING_PROFILES.standard);
  assert.equal(normalizePacingProfile("nope"), XHS_PACING_PROFILES.standard);
  assert.equal(normalizePacingProfile(1), XHS_PACING_PROFILES.standard);
  assert.equal(normalizePacingProfile([]), XHS_PACING_PROFILES.standard);
  assert.equal(normalizePacingProfile("  fast  "), XHS_PACING_PROFILES.fast);
  assert.equal(normalizePacingProfile(XHS_PACING_PROFILES.relaxed), XHS_PACING_PROFILES.relaxed);

  const raw = [5000, -20];
  const custom = normalizePacingProfile({
    id: " fast ",
    label: "  自定义快读  ",
    cardSkimMs: raw,
    bodyReadExtraMaxMs: -5,
    feedScrollRatio: [1.5, 0.2],
    commentScrollSteps: [4.2, 1.2],
    microBreakEveryNotes: "nope",
    noteOpenSettleMs: 900,
  });
  assert.deepEqual(raw, [5000, -20]);
  assert.equal(custom.id, "fast");
  assert.equal(custom.label, "自定义快读");
  assert.deepEqual(custom.cardSkimMs, [0, 5000]);
  assert.equal(custom.bodyReadExtraMaxMs, 0);
  assert.deepEqual(custom.feedScrollRatio, [0.2, 1.5]);
  assert.deepEqual(custom.commentScrollSteps, [1, 4]);
  assert.deepEqual(custom.microBreakEveryNotes, [4, 5]);
  assert.deepEqual(custom.noteOpenSettleMs, [900, 900]);
  assert.deepEqual(custom.imageSwipeDelayMs, [...XHS_PACING_PROFILES.fast.imageSwipeDelayMs]);
  assert.notEqual(custom.imageSwipeDelayMs, XHS_PACING_PROFILES.fast.imageSwipeDelayMs);
  assert.equal(Object.isFrozen(custom), true);
  assert.equal(Object.isFrozen(custom.cardSkimMs), true);
  assert.equal(XHS_PACING_PROFILES.fast.cardSkimMs[0], 800);
  assert.deepEqual(normalizePacingProfile(custom), custom);

  const named = normalizePacingProfile({ id: "custom", label: "慢一点", cardSkimMs: -10 });
  assert.equal(named.id, "custom");
  assert.equal(named.label, "慢一点");
  assert.deepEqual(named.cardSkimMs, [0, 0]);
  assert.deepEqual(named.bodyReadBaseMs, [...XHS_PACING_PROFILES.standard.bodyReadBaseMs]);
  assert.equal(normalizePacingProfile({ bodyReadExtraMaxMs: [1000, 5000] }).bodyReadExtraMaxMs, 5000);
});

test("sampleDurationMs 用两次均匀抽样的均值，并始终落在区间内", () => {
  assert.equal(sampleDurationMs([1000, 3000], scripted([0, 0])), 1000);
  assert.equal(sampleDurationMs([1000, 3000], scripted([1, 1])), 3000);
  assert.equal(sampleDurationMs([1000, 3000], scripted([0, 1])), 2000);
  assert.equal(sampleDurationMs([1000, 3000], scripted([1, 0])), 2000);
  assert.equal(sampleDurationMs([1000, 3000], scripted([0.25, 0.75])), 2000);
  assert.equal(sampleDurationMs([100, 200], scripted([5, -3])), 150);
  assert.equal(sampleDurationMs([100, 200], scripted([Number.NaN, undefined])), 100);

  let draws = 0;
  const counting = () => {
    draws += 1;
    return 0.5;
  };
  assert.equal(sampleDurationMs([0, 1000], counting), 500);
  assert.equal(draws, 2);
  assert.equal(sampleDurationMs(1800, counting), 1800);
  assert.equal(sampleDurationMs("2400", counting), 2400);
  assert.equal(draws, 2);
  assert.equal(sampleDurationMs(-30), 0);
  assert.equal(sampleDurationMs(null), 0);
  assert.equal(sampleDurationMs(undefined), 0);
  assert.equal(sampleDurationMs(Number.POSITIVE_INFINITY), 0);
  assert.equal(sampleDurationMs(["3000", "1000"], constant(0)), 1000);
  assert.equal(sampleDurationMs([Number.NaN, 400], constant(1)), 400);
  assert.equal(sampleDurationMs([1000, 1000], null), 1000);

  const random = mulberry32(20261208);
  let center = 0;
  let total = 0;
  const samples = 4000;
  for (let i = 0; i < samples; i += 1) {
    const value = sampleDurationMs([0, 1000], random);
    assert.equal(Number.isInteger(value), true);
    assert.ok(value >= 0 && value <= 1000);
    total += value;
    if (value >= 250 && value <= 750) center += 1;
  }
  assert.ok(center / samples > 0.68, `center mass ${center / samples}`);
  assert.ok(Math.abs(total / samples - 500) < 40);

  for (const id of PROFILES) {
    const profile = XHS_PACING_PROFILES[id];
    for (const field of DURATION_FIELDS) {
      const [min, max] = profile[field];
      for (let i = 0; i < 20; i += 1) {
        const value = sampleDurationMs(profile[field], Math.random);
        assert.ok(value >= min && value <= max, `${id}.${field}=${value}`);
        assert.equal(Number.isInteger(value), true);
      }
    }
  }
});

test("sampleRatio 返回区间内两位小数", () => {
  assert.equal(sampleRatio([0.35, 0.85], constant(0)), 0.35);
  assert.equal(sampleRatio([0.35, 0.85], constant(1)), 0.85);
  assert.equal(sampleRatio([0.45, 0.9], constant(0.5)), 0.68);
  assert.equal(sampleRatio([0.55, 0.92], constant(0)), 0.55);
  assert.equal(sampleRatio([0.55, 0.92], constant(1)), 0.92);
  assert.equal(sampleRatio(0.7), 0.7);
  assert.equal(sampleRatio(-0.4), 0);
  assert.equal(sampleRatio(null), 0);
  assert.equal(sampleRatio([0.9, 0.2], constant(0)), 0.2);
  assert.equal(sampleRatio([1, 1.5], constant(1)), 1.5);
  assert.equal(sampleRatio([1, 1.5], scripted([2, -4])), 1.25);

  for (const id of PROFILES) {
    const range = XHS_PACING_PROFILES[id].feedScrollRatio;
    for (let i = 0; i < 30; i += 1) {
      const ratio = sampleRatio(range, Math.random);
      assert.ok(ratio >= range[0] && ratio <= range[1]);
      assert.equal(ratio, Math.round(ratio * 100) / 100);
    }
  }
});

test("短文、中文与长文拆成 1/2/3 段阅读，正文停留被额外上限截断", () => {
  const cases = [
    { chars: 0, steps: 1 },
    { chars: 119, steps: 1 },
    { chars: 120, steps: 2 },
    { chars: 400, steps: 2 },
    { chars: 401, steps: 3 },
    { chars: 10000, steps: 3 },
  ];
  for (const id of PROFILES) {
    const profile = XHS_PACING_PROFILES[id];
    for (const end of [0, 1]) {
      for (const { chars, steps } of cases) {
        const plan = estimateArticleReadPlan(
          { title: "", content: "字".repeat(chars) },
          id,
          constant(end),
        );
        const dwell = expectedBodyDwell(profile, chars, end);
        assert.equal(plan.bodyScrollSteps.length, steps);
        assert.deepEqual(plan.bodyScrollSteps.map(step => step.dwellMs), evenSplit(dwell, steps));
        assert.equal(plan.bodyScrollSteps[0].ratio, end === 0 ? 0.35 : 0.85);
        assert.equal(plan.openGlanceMs, endpoint(profile.noteOpenSettleMs, end));
        assert.equal(plan.closePauseMs, endpoint(profile.afterClosePauseMs, end));
        assert.equal(plan.imageSwipes.length, 0);
        assert.equal(plan.commentScrollSteps.length, 0);
        assert.equal(plan.expandComments, false);
        assert.equal(plan.expandDelayMs, 0);
        assertPlanSums(plan);
      }
    }
  }

  const titleOnly = estimateArticleReadPlan({ title: "题".repeat(120), content: "" }, "standard", constant(0));
  assert.equal(titleOnly.bodyScrollSteps.length, 2);
  const split = estimateArticleReadPlan({ title: "题".repeat(100), content: "正".repeat(30) }, "standard", constant(0));
  assert.equal(split.bodyScrollSteps.length, 2);
  const shortPieces = estimateArticleReadPlan({ title: "题".repeat(100), content: "正".repeat(19) }, "standard", constant(0));
  assert.equal(shortPieces.bodyScrollSteps.length, 1);

  const capped = estimateArticleReadPlan({ content: "x".repeat(10000) }, "standard", constant(1));
  const capSum = capped.bodyScrollSteps.reduce((sum, step) => sum + step.dwellMs, 0);
  assert.equal(capSum, 3800 + 8000);
  assert.ok(capSum < 10000 * 15);
});

test("多图轮播按 1..min(3, 张数-1) 滑动，单图不滑", () => {
  for (const images of [0, 1, -3, 1.9]) {
    const plan = estimateArticleReadPlan({ content: "hi", imageCount: images }, "standard", constant(1));
    assert.deepEqual(plan.imageSwipes, []);
  }
  const one = estimateArticleReadPlan({ imageCount: 2, content: "hi" }, "fast", constant(0));
  assert.deepEqual(one.imageSwipes, [{ index: 1, delayMs: 900 }]);

  const low = estimateArticleReadPlan({ imageCount: "8", content: "hi" }, "standard", constant(0));
  assert.deepEqual(low.imageSwipes, [{ index: 1, delayMs: 1400 }]);

  const high = estimateArticleReadPlan({ imageCount: 8, content: "hi" }, "standard", constant(1));
  assert.equal(high.imageSwipes.length, 3);
  high.imageSwipes.forEach((swipe, index) => {
    assert.equal(swipe.index, index + 1);
    assert.equal(swipe.delayMs, 3200);
  });

  const twoOfThree = estimateArticleReadPlan({ imageCount: 3, content: "hi" }, "relaxed", constant(1));
  assert.equal(twoOfThree.imageSwipes.length, 2);
  assert.deepEqual(twoOfThree.imageSwipes.map(swipe => swipe.index), [1, 2]);
  assert.ok(twoOfThree.imageSwipes.every(swipe => swipe.delayMs === 4200));
});

test("无评论不滚动；评论越多步数越多，但被档位钳制", () => {
  const none = estimateArticleReadPlan({
    content: "x".repeat(20),
    commentCount: 0,
    commentsLoaded: 0,
    hasMoreComments: false,
  }, "standard", constant(1));
  assert.deepEqual(none.commentScrollSteps, []);
  assert.equal(none.expandComments, false);
  assert.equal(none.expandDelayMs, 0);

  const cases = [
    ["standard", 1, 1, 1],
    ["standard", 8, 0, 1],
    ["standard", 8, 1, 2],
    ["standard", 40, 1, 3],
    ["fast", 40, 1, 2],
    ["relaxed", 1, 0, 2],
    ["relaxed", 40, 1, 3],
  ];
  for (const [id, comments, end, expected] of cases) {
    const profile = XHS_PACING_PROFILES[id];
    const plan = estimateArticleReadPlan({ content: "note", commentCount: comments }, id, constant(end));
    assert.equal(plan.commentScrollSteps.length, expected);
    assert.equal(expected, commentStepsFor(comments, profile, end));
    assertSortedRatios(plan.commentScrollSteps, 0.45, 0.9);
    assert.ok(plan.commentScrollSteps.every(step => step.dwellMs === endpoint(profile.commentScrollStepMs, end)));
    assert.equal(plan.expandComments, false);
    assert.equal(plan.expandDelayMs, 0);
    assertPlanSums(plan);
  }

  const loaded = estimateArticleReadPlan({
    commentCount: 0,
    commentsLoaded: 5,
    content: "note",
  }, "standard", constant(1));
  assert.equal(loaded.commentScrollSteps.length, 2);

  const more = estimateArticleReadPlan({
    content: "note",
    commentCount: 0,
    hasMoreComments: true,
  }, "fast", constant(0));
  assert.equal(more.expandComments, true);
  assert.equal(more.expandDelayMs, 800);
  assert.deepEqual(more.commentScrollSteps, []);
  assertPlanSums(more);

  let plainCalls = 0;
  let expandCalls = 0;
  estimateArticleReadPlan({ content: "x".repeat(10) }, "standard", () => {
    plainCalls += 1;
    return 0;
  });
  estimateArticleReadPlan({ content: "x".repeat(10), hasMoreComments: true }, "standard", () => {
    expandCalls += 1;
    return 0;
  });
  assert.equal(expandCalls, plainCalls + 2);
});

test("完整笔记计划的总时长等于各段之和，慢读长于快读", () => {
  const meta = {
    title: "夏日护肤",
    content: "文".repeat(260),
    imageCount: 5,
    commentCount: 12,
    commentsLoaded: 4,
    hasMoreComments: true,
  };
  for (const id of PROFILES) {
    for (const end of [0, 1]) {
      const plan = estimateArticleReadPlan(meta, id, constant(end));
      const profile = XHS_PACING_PROFILES[id];
      assert.equal(plan.bodyScrollSteps.length, 2);
      assert.equal(plan.imageSwipes.length, end === 0 ? 1 : 3);
      assert.equal(plan.commentScrollSteps.length, commentStepsFor(12, profile, end));
      assert.equal(plan.expandComments, true);
      assert.equal(plan.expandDelayMs, endpoint(profile.commentExpandDelayMs, end));
      assertSortedRatios(plan.bodyScrollSteps, 0.35, 0.85);
      assertSortedRatios(plan.commentScrollSteps, 0.45, 0.9);
      assertPlanSums(plan);
    }
  }
  for (const end of [0, 1]) {
    const relaxed = estimateArticleReadPlan(meta, "relaxed", constant(end)).totalEstimatedMs;
    const fast = estimateArticleReadPlan(meta, "fast", constant(end)).totalEstimatedMs;
    assert.ok(relaxed > fast, `end ${end}: relaxed ${relaxed} vs fast ${fast}`);
  }

  for (let i = 0; i < 25; i += 1) {
    const plan = estimateArticleReadPlan(meta, "standard", Math.random);
    assert.ok(plan.imageSwipes.length >= 1 && plan.imageSwipes.length <= 3);
    assert.ok(plan.commentScrollSteps.length >= 1 && plan.commentScrollSteps.length <= 3);
    assert.equal(plan.bodyScrollSteps.length, bodyStepsFor(meta.title.length + meta.content.length));
    assertPlanSums(plan);
    assert.ok(plan.totalEstimatedMs > 0);
  }
});

test("非法笔记元数据和未知档位回退到可执行计划", () => {
  const plan = estimateArticleReadPlan(null, "turbo", constant(0));
  assert.equal(plan.openGlanceMs, XHS_PACING_PROFILES.standard.noteOpenSettleMs[0]);
  assert.equal(plan.bodyScrollSteps.length, 1);
  assert.deepEqual(plan.imageSwipes, []);
  assert.deepEqual(plan.commentScrollSteps, []);
  assert.equal(plan.expandDelayMs, 0);
  assertPlanSums(plan);

  const messy = estimateArticleReadPlan({
    title: { bad: true },
    content: 12345,
    imageCount: -2,
    commentCount: "0",
    commentsLoaded: -4,
    hasMoreComments: 0,
  }, { id: "standard", cardSkimMs: [50, 10] }, constant(1));
  assert.equal(messy.bodyScrollSteps.length, 1);
  assert.equal(messy.bodyScrollSteps[0].dwellMs, expectedBodyDwell(XHS_PACING_PROFILES.standard, 5, 1));
  assert.equal(messy.expandComments, false);
  assert.doesNotThrow(() => estimateArticleReadPlan({ content: { text: "x" } }, "fast"));
});

test("浏览节奏控制器：扫卡、信息流、切词与笔记计划", () => {
  assert.equal(createBrowsingRhythm().profile, XHS_PACING_PROFILES.standard);
  assert.equal(createBrowsingRhythm(null).profile.id, "standard");
  assert.equal(createBrowsingRhythm({ profile: "turbo" }).profile, XHS_PACING_PROFILES.standard);

  const low = createBrowsingRhythm({ profile: "standard", random: constant(0) });
  const high = createBrowsingRhythm({ profile: "standard", random: constant(1) });
  assert.equal(low.nextCardSkimMs(), 1200);
  assert.equal(high.nextCardSkimMs(), 2800);
  assert.deepEqual(low.nextFeedScroll(), { pauseMs: 2400, scrollRatio: 0.55 });
  assert.deepEqual(high.nextFeedScroll(), { pauseMs: 5200, scrollRatio: 0.92 });
  assert.equal(low.nextKeywordSwitchMs(), 4000);
  assert.equal(high.nextKeywordSwitchMs(), 8200);
  assert.ok(low.nextFeedScroll().scrollRatio < high.nextFeedScroll().scrollRatio);

  const fast = createBrowsingRhythm({
    profile: { id: "fast", noteOpenSettleMs: [500, 100] },
    random: constant(0),
  });
  assert.deepEqual(fast.profile.noteOpenSettleMs, [100, 500]);
  const planned = fast.planNoteReading({ content: "hi", imageCount: 4, commentCount: 1 });
  assert.equal(planned.openGlanceMs, 100);
  assert.equal(planned.imageSwipes.length, 1);
  assert.equal(planned.imageSwipes[0].delayMs, XHS_PACING_PROFILES.fast.imageSwipeDelayMs[0]);
  assert.equal(planned.commentScrollSteps.length, 1);

  const other = createBrowsingRhythm({ profile: "relaxed", random: constant(0) });
  fast.onNoteFinished();
  assert.equal(fast.notesRead, 1);
  assert.equal(other.notesRead, 0);
});

test("微休息按抽样间隔触发，触发后重新排期", () => {
  function breakNotes(profile, end, rounds = 12) {
    const rhythm = createBrowsingRhythm({ profile, random: constant(end) });
    const hits = [];
    for (let i = 0; i < rounds; i += 1) {
      const result = rhythm.onNoteFinished();
      assert.equal(result.notesRead, i + 1);
      assert.equal(result.notesRead, rhythm.notesRead);
      assert.equal(result.afterCloseMs, endpoint(XHS_PACING_PROFILES[profile].afterClosePauseMs, end));
      if (result.tookMicroBreak) {
        assert.ok(result.microBreakMs > 0);
        assert.equal(result.microBreakMs, endpoint(XHS_PACING_PROFILES[profile].microBreakMs, end));
        hits.push(result.notesRead);
      } else {
        assert.equal(result.microBreakMs, 0);
        assert.equal(result.tookMicroBreak, false);
      }
    }
    assert.equal(rhythm.getStats().microBreaksTaken, hits.length);
    assert.equal(rhythm.getStats().notesRead, rounds);
    assert.equal(rhythm.getStats().profile, rhythm.profile);
    return hits;
  }

  assert.deepEqual(breakNotes("relaxed", 0), [2, 4, 6, 8, 10, 12]);
  assert.deepEqual(breakNotes("standard", 0), [3, 6, 9, 12]);
  assert.deepEqual(breakNotes("fast", 0), [4, 8, 12]);
  assert.deepEqual(breakNotes("relaxed", 1), [3, 6, 9, 12]);
  assert.deepEqual(breakNotes("standard", 1), [4, 8, 12]);
  assert.deepEqual(breakNotes("fast", 1, 10), [5, 10]);

  const everyNote = createBrowsingRhythm({
    profile: { microBreakEveryNotes: [1, 1], microBreakMs: [0, 0] },
    random: constant(0),
  });
  const first = everyNote.onNoteFinished();
  assert.equal(first.tookMicroBreak, true);
  assert.equal(first.microBreakMs, 1);
  assert.equal(everyNote.getStats().microBreaksTaken, 1);

  // 初始间隔用 [0,0] → 3 篇；第 3 篇的下一次间隔用 [1,1] → 4 篇，所以下一次休息在第 7 篇。
  const values = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  const rhythm = createBrowsingRhythm({ profile: "standard", random: scripted(values, 0) });
  const results = Array.from({ length: 7 }, () => rhythm.onNoteFinished());
  assert.equal(results[0].tookMicroBreak, false);
  assert.equal(results[1].tookMicroBreak, false);
  assert.equal(results[2].tookMicroBreak, true);
  assert.equal(results[2].microBreakMs, 13500);
  assert.equal(results[2].afterCloseMs, 2000);
  assert.equal(results[3].tookMicroBreak, false);
  assert.equal(results[4].tookMicroBreak, false);
  assert.equal(results[5].tookMicroBreak, false);
  assert.equal(results[6].tookMicroBreak, true);
  assert.equal(results[6].microBreakMs, 6500);
  assert.equal(rhythm.getStats().microBreaksTaken, 2);
  assert.equal(rhythm.notesRead, 7);
});
