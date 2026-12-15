#!/usr/bin/env node
/**
 * Generate a PageLens feature-map coverage report from Bombadil run artifacts
 * (and optionally an MV3 E2E report.json).
 *
 * Usage:
 *   node scripts/bombadil/feature-map-report.mjs --input /tmp/pagelens-bombadil-p2
 *   node scripts/bombadil/feature-map-report.mjs --input /tmp/run --e2e-report /tmp/e2e/report.json --output /tmp/out
 *   node scripts/bombadil/feature-map-report.mjs --input /tmp/run --step-summary "$GITHUB_STEP_SUMMARY"
 */
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { requiredVisits } from './coverage.js';

export const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const DEFAULT_FEATURE_MAP_PATH = resolve(REPO_ROOT, 'docs/feature-map.md');
export const DEFAULT_NATIVE_ACCEPTANCE_PATH = resolve(REPO_ROOT, 'docs/mv3-native-acceptance.md');
export const DEFAULT_MV3_SCENARIOS_PATH = resolve(REPO_ROOT, 'scripts/e2e/mv3-scenarios.mjs');

export const MANUAL_ACCEPTANCE_SECTIONS = Object.freeze({
  1: '1. Chrome 可选权限弹窗（tabs 与站点访问权限授予、撤销与恢复）',
  2: '2. 原生 chrome.sidePanel 侧栏、工具栏图标与网页右键菜单',
  3: '3. 系统目录 / 文件选择器（Obsidian 文稿目录、Skill 目录及重授权）',
  4: '4. Native Messaging Host（com.pagelens.host）连接与本机命令权限弹窗',
  5: '5. 商家官方登录系统弹窗与风控验证码人工介入边界',
});

export const MV3_E2E_SCENARIO_IDS = Object.freeze([
  'sw-lifecycle-routing-and-storage',
  'single-window-sidepanel-tab-context',
  'focus-tab-binding-and-surface-coordination',
  'cross-window-context-and-session-isolation',
]);

/**
 * Drift-checked index mapping `docs/feature-map.md` `用户入口` rows to:
 * - `bombadilStates`: qualified `<scenario>:<state>` keys matching `requiredVisits`
 * - `mv3E2eScenarios`: real MV3 E2E scenario IDs in `scripts/e2e/mv3-scenarios.mjs`
 * - `manualSections`: section numbers in `docs/mv3-native-acceptance.md`
 */
export const FEATURE_MAP_COVERAGE_INDEX = Object.freeze([
  {
    entry: '对话框 → 发送 `#btn-send`',
    bombadilStates: ['panel:context-off', 'panel:article-context', 'panel:parallel-streaming'],
    mv3E2eScenarios: ['single-window-sidepanel-tab-context', 'cross-window-context-and-session-isolation'],
    manualSections: [],
  },
  {
    entry: '新对话 `#btn-new`、并行会话标签条 `#session-bar`、新建并行会话 `#btn-session-add`',
    bombadilStates: [
      'panel:parallel-draft-isolated',
      'panel:parallel-streaming',
      'panel:parallel-stop-isolated',
      'panel:parallel-b-completed',
    ],
    mv3E2eScenarios: ['cross-window-context-and-session-isolation'],
    manualSections: [],
  },
  {
    entry: '站点限流与停机恢复条 `#origin-pacer-bar`',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [5],
  },
  {
    entry: '独立标签页 `#btn-open-tab`、会话栏 `#focus-sidebar`、选择网页 `#btn-pick-page`',
    bombadilStates: [],
    mv3E2eScenarios: ['sw-lifecycle-routing-and-storage', 'focus-tab-binding-and-surface-coordination'],
    manualSections: [1],
  },
  {
    entry: '截图 `#btn-shot`、去掉网页上下文 `#btn-clear-ref`',
    bombadilStates: ['panel:context-off', 'panel:article-context'],
    mv3E2eScenarios: ['single-window-sidepanel-tab-context'],
    manualSections: [],
  },
  {
    entry: '生成中的回复 `#msgs`',
    bombadilStates: ['panel:parallel-streaming', 'panel:parallel-stop-isolated', 'panel:parallel-b-completed'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '历史会话 `#btn-history`',
    bombadilStates: ['panel:history'],
    mv3E2eScenarios: ['cross-window-context-and-session-isolation'],
    manualSections: [],
  },
  {
    entry: '窗口协作 `#window-mail`、新建任务窗口 `#btn-new-window`',
    bombadilStates: [],
    mv3E2eScenarios: ['cross-window-context-and-session-isolation'],
    manualSections: [],
  },
  {
    entry: '右键「用 PageLens 问选区」或「剪藏到 PageLens 智库」',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [2],
  },
  {
    entry: '旁注分支 `#btn-sidechat-header`',
    bombadilStates: ['panel:alpha-draft', 'panel:beta-draft', 'panel:alpha-restored'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '剪藏知识图谱',
    bombadilStates: ['graph:two-sources', 'graph:one-source', 'graph:domain-filter', 'graph:empty'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '设置 → 基础配置／高级配置 `#btn-settings`',
    bombadilStates: ['settings:basic', 'settings:advanced', 'panel:settings-consent'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '界面主题 `#block-answer`、重置配色 `#btn-theme-reset`',
    bombadilStates: [],
    mv3E2eScenarios: ['sw-lifecycle-routing-and-storage'],
    manualSections: [],
  },
  {
    entry: '安全授权 `#hitl-mode`、调整授权 `#btn-trust-edit`、允许执行 `#btn-hitl-approve`',
    bombadilStates: ['panel:hitl-queued', 'panel:hitl-approved', 'panel:hitl-rejected'],
    mv3E2eScenarios: [],
    manualSections: [4],
  },
  {
    entry: '允许当前站点 `#btn-allow-current-site`',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [1],
  },
  {
    entry: '本机命令 `#native-shell`、测试 host `#btn-native-test`',
    bombadilStates: ['panel:settings-consent'],
    mv3E2eScenarios: [],
    manualSections: [4],
  },
  {
    entry: '文件 inbox `#agent-inbox`、立即检查 `#btn-inbox-poll`',
    bombadilStates: [],
    mv3E2eScenarios: ['sw-lifecycle-routing-and-storage'],
    manualSections: [],
  },
  {
    entry: '设置 → 高级配置 → TikTok Shop 审核跟踪 `#settings-group-mx-approval`',
    bombadilStates: ['marketplace:tiktok-dedup-submitted'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '风控组件测试页 `npm run playground:risk-control`',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [5],
  },
  {
    entry: '写入文稿文件夹 `#btn-obsidian`',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [3],
  },
  {
    entry: '侧栏输入框、高级配置 → Skill 目录 `#btn-skills-pick`',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [3],
  },
  {
    entry: '高级配置 → Agent 网关 `#agent-gateway`',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [4],
  },
  {
    entry: '工作流 `#btn-ptc-flow`',
    bombadilStates: ['panel:workflow-catalog-return'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '设置 → 基础配置 → 版本与远程工作流 `#block-flow-release`',
    bombadilStates: [],
    mv3E2eScenarios: ['sw-lifecycle-routing-and-storage'],
    manualSections: [],
  },
  {
    entry: '工作流 → Temu → 全托管',
    bombadilStates: ['marketplace:hosted-form-restored', 'marketplace:hosted-dedup-submitted'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '对话框上方 `#workflow-shortcuts`',
    bombadilStates: [
      'panel:shopee-seller',
      'panel:amazon-product',
      'panel:temu-seller',
      'panel:temu-permission',
      'panel:temu-granted',
    ],
    mv3E2eScenarios: [],
    manualSections: [1],
  },
  {
    entry: '工作流 → 小红书 → 热点话题获客',
    bombadilStates: [
      'xhs:xhs-opened',
      'xhs:lead-a-dm-preview',
      'xhs:lead-a-draft-prefilled',
      'xhs:lead-b-invalidated-old',
      'xhs:lead-b-dm-refreshed',
      'xhs:lead-a-custom-edited-invalidated',
      'xhs:sensitive-word-blocked',
      'xhs:cooldown-lead-blocked',
      'xhs:live-toggle-guarded',
    ],
    mv3E2eScenarios: [],
    manualSections: [5],
  },
  {
    entry: '提取商品、工作流 → 商品库',
    bombadilStates: ['marketplace:product-library-saved'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '跨境 Bot → 平台与账号',
    bombadilStates: [],
    mv3E2eScenarios: [],
    manualSections: [5],
  },
  {
    entry: '工作流 → Temu → 商品上架',
    bombadilStates: [
      'marketplace:temu-notes-isolated',
      'marketplace:temu-form-restored',
      'marketplace:temu-sku-bound',
      'marketplace:temu-bad-sku-blocked',
    ],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: '工作流 → Shopee → 商品上架',
    bombadilStates: [
      'marketplace:shopee-sku-bound',
      'marketplace:shopee-bad-sku-blocked',
      'marketplace:shopee-form-restored',
    ],
    mv3E2eScenarios: [],
    manualSections: [],
  },
  {
    entry: 'TikTok 墨西哥商品草稿 → 输入商品链接',
    bombadilStates: ['marketplace:tiktok-sku-bound-and-blocked', 'marketplace:tiktok-dedup-submitted'],
    mv3E2eScenarios: [],
    manualSections: [],
  },
]);

function splitMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length - 1) {
      current += trimmed[i + 1];
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function extractMarkdownLinks(text) {
  const links = [];
  for (const match of String(text || '').matchAll(/\[([^\]\n]+)\]\(([^)\s]+)\)/g)) {
    links.push({ label: match[1].trim(), target: match[2].trim() });
  }
  return links;
}

function extractControlIds(text) {
  return [...new Set([...String(text || '').matchAll(/`(#[\w-]+)`/g)].map(m => m[1]))];
}

export function parseFeatureMapMarkdown(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const rows = [];
  let inTable = false;
  let sawSeparator = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!inTable) {
      if (trimmed.startsWith('| 用户入口') && trimmed.includes('| 从哪里验证')) {
        inTable = true;
      }
      continue;
    }
    if (!trimmed.startsWith('|')) {
      if (sawSeparator) break;
      continue;
    }
    const cells = splitMarkdownTableRow(trimmed);
    if (!cells || cells.length < 4) continue;
    if (!sawSeparator) {
      if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) {
        sawSeparator = true;
      }
      continue;
    }
    const [entry, behavior, implementation, verification] = cells;
    if (!entry) continue;
    rows.push({
      index: rows.length + 1,
      lineNumber: i + 1,
      entry,
      controls: extractControlIds(entry),
      behavior,
      implementationRefs: extractMarkdownLinks(implementation),
      verificationRefs: extractMarkdownLinks(verification),
      verificationText: verification,
    });
  }
  return rows;
}

export function parseNativeAcceptanceSections(markdown) {
  const sections = new Map();
  for (const match of String(markdown || '').matchAll(/^###\s+(\d+)\.\s+(.+)$/gm)) {
    sections.set(Number(match[1]), match[2].trim());
  }
  return sections;
}

export function parseMv3ScenarioIdsFromSource(source) {
  const ids = [];
  for (const match of String(source || '').matchAll(/\bid:\s*['"]([a-z0-9-]+)['"]\s*,\s*\n\s*title:/g)) {
    ids.push(match[1]);
  }
  return ids;
}

export function allRequiredVisitKeys(visitsByScenario = requiredVisits) {
  const keys = [];
  for (const [scenario, states] of Object.entries(visitsByScenario)) {
    for (const state of states) {
      keys.push(`${scenario}:${state}`);
    }
  }
  return keys;
}

export function validateCoverageIndex({
  featureRows,
  coverageIndex = FEATURE_MAP_COVERAGE_INDEX,
  visitsByScenario = requiredVisits,
  mv3ScenarioIds = MV3_E2E_SCENARIO_IDS,
  nativeAcceptanceSections = null,
} = {}) {
  const errors = [];
  const rowEntries = new Set(featureRows.map(row => row.entry));
  const seenIndexEntries = new Set();
  const validBombadilKeys = new Set(allRequiredVisitKeys(visitsByScenario));
  const validMv3Ids = new Set(mv3ScenarioIds);
  const mappedBombadilKeys = new Set();

  for (const mapping of coverageIndex) {
    if (!mapping.entry || !rowEntries.has(mapping.entry)) {
      errors.push(`Index entry missing from docs/feature-map.md: ${mapping.entry}`);
    }
    if (seenIndexEntries.has(mapping.entry)) {
      errors.push(`Duplicate index entry: ${mapping.entry}`);
    }
    seenIndexEntries.add(mapping.entry);

    for (const key of mapping.bombadilStates || []) {
      if (!validBombadilKeys.has(key)) {
        errors.push(`Unknown Bombadil requiredVisit state "${key}" in entry "${mapping.entry}"`);
      } else {
        mappedBombadilKeys.add(key);
      }
    }

    for (const scenarioId of mapping.mv3E2eScenarios || []) {
      if (!validMv3Ids.has(scenarioId)) {
        errors.push(`Unknown MV3 E2E scenario "${scenarioId}" in entry "${mapping.entry}"`);
      }
    }

    for (const sec of mapping.manualSections || []) {
      if (!(sec in MANUAL_ACCEPTANCE_SECTIONS)) {
        errors.push(`Unknown manual acceptance section "${sec}" in entry "${mapping.entry}"`);
      }
      if (nativeAcceptanceSections && !nativeAcceptanceSections.has(sec)) {
        errors.push(`Manual acceptance section ${sec} missing from docs/mv3-native-acceptance.md`);
      }
    }
  }

  for (const requiredKey of validBombadilKeys) {
    if (!mappedBombadilKeys.has(requiredKey)) {
      errors.push(`Unmapped Bombadil requiredVisit state in coverage.js: ${requiredKey}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      totalRequiredBombadilStates: validBombadilKeys.size,
      mappedBombadilStates: mappedBombadilKeys.size,
      indexedFeatureRows: seenIndexEntries.size,
    },
  };
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function walkReportFiles(dir, results = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'screenshots') continue;
      await walkReportFiles(full, results);
    } else if (entry.isFile() && entry.name === 'report.json') {
      results.push(full);
    }
  }
  return results;
}

function inferScenarioFromDir(caseDir, runMeta) {
  if (runMeta?.name && typeof runMeta.name === 'string') {
    return {
      scenario: runMeta.name,
      width: Number.isInteger(runMeta.width) ? runMeta.width : null,
    };
  }
  const match = basename(caseDir).match(/^([a-z0-9_-]+)-(\d+)$/i);
  if (match && match[1] in requiredVisits) {
    return { scenario: match[1], width: Number(match[2]) };
  }
  return { scenario: '', width: null };
}

export async function discoverBombadilReports(inputPaths) {
  const dirs = (Array.isArray(inputPaths) ? inputPaths : [inputPaths]).filter(Boolean).map(p => resolve(p));
  const reportPaths = [];
  for (const dir of dirs) {
    const info = await stat(dir).catch(() => null);
    if (!info) continue;
    if (info.isFile() && basename(dir) === 'report.json') {
      reportPaths.push(dir);
    } else if (info.isDirectory()) {
      await walkReportFiles(dir, reportPaths);
    }
  }

  const cases = [];
  const seenPaths = new Set();
  for (const reportPath of reportPaths.sort()) {
    if (seenPaths.has(reportPath)) continue;
    seenPaths.add(reportPath);

    const report = await readJsonSafe(reportPath);
    if (!report || !Array.isArray(report.visited) || !Array.isArray(report.missing)) continue;
    const caseDir = dirname(reportPath);
    const runMeta = await readJsonSafe(join(caseDir, 'run.json'));
    const { scenario, width } = inferScenarioFromDir(caseDir, runMeta);
    if (!scenario || !(scenario in requiredVisits)) continue;

    cases.push({
      caseId: width ? `${scenario}-${width}` : scenario,
      scenario,
      width,
      status: report.status || 'unknown',
      code: report.code ?? null,
      elapsedMs: report.elapsedMs ?? null,
      visited: [...new Set(report.visited)],
      missing: [...new Set(report.missing)],
      traceExists: Boolean(report.traceExists),
      profile: runMeta?.profile || null,
      timeLimit: runMeta?.timeLimit || null,
      reportPath,
      caseDir,
      isReplay: Boolean(report.replay),
    });
  }
  return cases;
}

export async function loadMv3E2eReport(e2eReportPath) {
  if (!e2eReportPath) return null;
  const resolved = resolve(e2eReportPath);
  const raw = await readJsonSafe(resolved);
  if (!raw || !Array.isArray(raw.scenarios)) {
    throw new Error(`Invalid MV3 E2E report.json at ${resolved}`);
  }
  const byId = new Map();
  for (const item of raw.scenarios) {
    if (item?.id) byId.set(item.id, item);
  }
  return {
    path: resolved,
    status: raw.status || 'unknown',
    summary: raw.summary || { total: raw.scenarios.length, passed: 0, failed: 0 },
    byId,
  };
}

function aggregateScenarioVisits(cases) {
  const byScenario = new Map();
  for (const item of cases) {
    const list = byScenario.get(item.scenario) || [];
    list.push(item);
    byScenario.set(item.scenario, list);
  }

  const scenarioSummary = {};
  const qualifiedVisited = new Set();
  const viewportGaps = new Map();

  for (const [scenario, reqStates] of Object.entries(requiredVisits)) {
    const executed = byScenario.get(scenario) || [];
    const visited = [];
    const missing = [];
    const partialAcrossViewports = [];

    for (const state of reqStates) {
      const key = `${scenario}:${state}`;
      if (executed.length === 0) {
        missing.push(state);
        continue;
      }
      const hitCases = executed.filter(c => c.visited.includes(state));
      const missCases = executed.filter(c => !c.visited.includes(state));
      if (missCases.length === 0) {
        visited.push(state);
        qualifiedVisited.add(key);
      } else {
        missing.push(state);
        if (hitCases.length > 0) {
          partialAcrossViewports.push({
            state,
            hitCases: hitCases.map(c => c.caseId),
            missCases: missCases.map(c => c.caseId),
          });
          viewportGaps.set(key, {
            hitCases: hitCases.map(c => c.caseId),
            missCases: missCases.map(c => c.caseId),
          });
        }
      }
    }

    scenarioSummary[scenario] = {
      executedCases: executed.map(c => ({
        caseId: c.caseId,
        width: c.width,
        status: c.status,
        elapsedMs: c.elapsedMs,
        traceExists: c.traceExists,
      })),
      requiredCount: reqStates.length,
      visitedCount: visited.length,
      missingCount: missing.length,
      visited,
      missing,
      partialAcrossViewports,
    };
  }

  return { scenarioSummary, qualifiedVisited, viewportGaps };
}

export function buildFeatureMapCoverageReport({
  featureRows,
  bombadilCases = [],
  e2eReport = null,
  coverageIndex = FEATURE_MAP_COVERAGE_INDEX,
  visitsByScenario = requiredVisits,
  mv3ScenarioIds = MV3_E2E_SCENARIO_IDS,
  nativeAcceptanceSections = null,
  generatedAt = new Date().toISOString(),
} = {}) {
  const indexValidation = validateCoverageIndex({
    featureRows,
    coverageIndex,
    visitsByScenario,
    mv3ScenarioIds,
    nativeAcceptanceSections,
  });

  const indexByEntry = new Map(coverageIndex.map(item => [item.entry, item]));
  const { scenarioSummary, qualifiedVisited, viewportGaps } = aggregateScenarioVisits(bombadilCases);

  const entries = featureRows.map(row => {
    const mapping = indexByEntry.get(row.entry) || null;
    const expectedStates = mapping?.bombadilStates ? [...mapping.bombadilStates] : [];
    const mappedE2eIds = mapping?.mv3E2eScenarios ? [...mapping.mv3E2eScenarios] : [];
    const manualSections = mapping?.manualSections ? [...mapping.manualSections] : [];

    const visitedStates = expectedStates.filter(key => qualifiedVisited.has(key));
    const missingStates = expectedStates.filter(key => !qualifiedVisited.has(key));
    const viewportGapDetails = missingStates
      .filter(key => viewportGaps.has(key))
      .map(key => ({ state: key, ...viewportGaps.get(key) }));

    let e2eStatus = 'none';
    const e2ePassedScenarios = [];
    const e2eFailedScenarios = [];
    const e2eMissingScenarios = [];

    if (mappedE2eIds.length > 0) {
      if (e2eReport) {
        for (const id of mappedE2eIds) {
          const found = e2eReport.byId.get(id);
          if (!found) e2eMissingScenarios.push(id);
          else if (found.status === 'passed') e2ePassedScenarios.push(id);
          else e2eFailedScenarios.push(id);
        }
        if (e2ePassedScenarios.length === mappedE2eIds.length) e2eStatus = 'verified';
        else if (e2ePassedScenarios.length > 0) e2eStatus = 'partial';
        else e2eStatus = 'failed';
      } else {
        e2eStatus = 'declared-only';
      }
    }

    let coverageLevel = 'unmapped';
    if (expectedStates.length > 0) {
      if (missingStates.length === 0) coverageLevel = 'covered';
      else if (visitedStates.length > 0) coverageLevel = 'partial';
      else coverageLevel = 'missing';
    } else if (mappedE2eIds.length > 0) {
      if (e2eStatus === 'verified' || e2eStatus === 'declared-only') coverageLevel = 'e2e-covered';
      else if (e2eStatus === 'partial') coverageLevel = 'partial';
      else coverageLevel = 'missing';
    } else if (manualSections.length > 0) {
      coverageLevel = 'manual-only';
    }

    return {
      index: row.index,
      lineNumber: row.lineNumber,
      entry: row.entry,
      controls: row.controls,
      coverageLevel,
      expectedStates,
      visitedStates,
      missingStates,
      viewportGapDetails,
      mv3E2eScenarios: mappedE2eIds,
      e2eStatus,
      e2ePassedScenarios,
      e2eFailedScenarios,
      e2eMissingScenarios,
      manualSections: manualSections.map(sec => ({
        section: sec,
        title: nativeAcceptanceSections?.get(sec) || MANUAL_ACCEPTANCE_SECTIONS[sec] || `Section ${sec}`,
      })),
      verificationRefs: row.verificationRefs,
    };
  });

  const byCoverageLevel = {
    covered: 0,
    partial: 0,
    missing: 0,
    'e2e-covered': 0,
    'manual-only': 0,
    unmapped: 0,
  };
  for (const item of entries) {
    byCoverageLevel[item.coverageLevel] = (byCoverageLevel[item.coverageLevel] || 0) + 1;
  }

  const allRequiredKeys = allRequiredVisitKeys(visitsByScenario);
  const visitedRequiredKeys = allRequiredKeys.filter(key => qualifiedVisited.has(key));
  const missingRequiredKeys = allRequiredKeys.filter(key => !qualifiedVisited.has(key));

  const passedCases = bombadilCases.filter(c => c.status === 'passed').length;
  const failedCases = bombadilCases.length - passedCases;

  return {
    schemaVersion: 1,
    generatedAt,
    indexValidation,
    e2eReportLoaded: Boolean(e2eReport),
    e2eReportStatus: e2eReport?.status || null,
    summary: {
      totalFeatureEntries: entries.length,
      mappedFeatureEntries: entries.length - byCoverageLevel.unmapped,
      byCoverageLevel,
      bombadilCases: {
        total: bombadilCases.length,
        passed: passedCases,
        failed: failedCases,
      },
      bombadilRequiredStates: {
        total: allRequiredKeys.length,
        visited: visitedRequiredKeys.length,
        missing: missingRequiredKeys.length,
        visitedKeys: visitedRequiredKeys,
        missingKeys: missingRequiredKeys,
      },
    },
    scenarios: scenarioSummary,
    cases: bombadilCases,
    entries,
  };
}

function escapeCell(text) {
  return String(text || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatLevelBadge(entry) {
  switch (entry.coverageLevel) {
    case 'covered':
      return '`covered`';
    case 'partial':
      return '`partial`';
    case 'missing':
      return '`missing`';
    case 'e2e-covered':
      return entry.e2eStatus === 'verified' ? '`e2e-covered` (verified)' : '`e2e-covered` (declared)';
    case 'manual-only':
      return '`manual-only`';
    default:
      return '`unmapped`';
  }
}

export function renderFeatureMapCoverageMarkdown(report) {
  const { summary, cases, scenarios, entries, indexValidation } = report;
  const levels = summary.byCoverageLevel;
  const lines = [];

  lines.push('# PageLens 功能地图 UI 自动化覆盖报告');
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  lines.push(`- 索引防漂移校验：${indexValidation.ok ? '**PASS**' : `**DRIFT (${indexValidation.errors.length})**`}（已索引 ${indexValidation.stats.indexedFeatureRows} 项功能入口，已映射 ${indexValidation.stats.mappedBombadilStates}/${indexValidation.stats.totalRequiredBombadilStates} 项 Bombadil 必达状态）`);
  lines.push(`- Bombadil 运行组数：\`${summary.bombadilCases.passed}/${summary.bombadilCases.total}\` 通过（失败 \`${summary.bombadilCases.failed}\`）`);
  lines.push(`- Bombadil 必达状态：\`${summary.bombadilRequiredStates.visited}/${summary.bombadilRequiredStates.total}\` 已到达，缺失 \`${summary.bombadilRequiredStates.missing}\``);
  lines.push(`- MV3 E2E 报告状态：${report.e2eReportLoaded ? `已加载（\`${report.e2eReportStatus}\`）` : '未提供（仅展示声明映射，可通过 `--e2e-report` 联动实跑结果）'}`);
  lines.push('');

  if (!indexValidation.ok) {
    lines.push('## 索引漂移告警');
    lines.push('');
    for (const err of indexValidation.errors) {
      lines.push(`- ${err}`);
    }
    lines.push('');
  }

  lines.push('## 覆盖级别汇总（`docs/feature-map.md` 共 ' + summary.totalFeatureEntries + ' 项入口）');
  lines.push('');
  lines.push('| 覆盖级别 | 条目数 | 说明 |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| \`covered\` | ${levels.covered} | 映射的 Bombadil 必达状态全部到达 |`);
  lines.push(`| \`partial\` | ${levels.partial} | 部分 Bombadil 状态或部分 MV3 E2E 场景到达 |`);
  lines.push(`| \`missing\` | ${levels.missing} | 应到达的 Bombadil 状态或 MV3 E2E 场景缺失/失败 |`);
  lines.push(`| \`e2e-covered\` | ${levels['e2e-covered']} | 由真实 MV3 Chromium E2E（\`scripts/e2e/mv3-scenarios.mjs\`）覆盖 |`);
  lines.push(`| \`manual-only\` | ${levels['manual-only']} | 原生浏览器/OS 权限与风控边界（见 \`docs/mv3-native-acceptance.md\`） |`);
  lines.push(`| \`unmapped\` | ${levels.unmapped} | 暂未映射至 Bombadil/MV3 E2E（由既有单测/脚本回归保护） |`);
  lines.push('');

  lines.push('## Bombadil 场景执行明细');
  lines.push('');
  if (cases.length === 0) {
    lines.push('_未在输入目录中发现 Bombadil `report.json` 产物。_');
    lines.push('');
  } else {
    lines.push('| 场景用例 | 状态 | 已到达 / 必达 | 缺失状态 | 耗时 (ms) | Trace |');
    lines.push('| --- | --- | ---: | --- | ---: | --- |');
    for (const c of cases) {
      const reqCount = requiredVisits[c.scenario]?.length ?? 0;
      const missingText = c.missing.length ? c.missing.map(s => `\`${s}\``).join(', ') : '—';
      lines.push(
        `| \`${c.caseId}\` | \`${c.status}\` | ${c.visited.length} / ${reqCount} | ${missingText} | ${c.elapsedMs ?? '—'} | ${c.traceExists ? 'yes' : 'no'} |`,
      );
    }
    lines.push('');
  }

  if (summary.bombadilRequiredStates.missingKeys.length > 0) {
    lines.push('## 缺失 Bombadil 状态清单');
    lines.push('');
    for (const key of summary.bombadilRequiredStates.missingKeys) {
      lines.push(`- \`${key}\``);
    }
    lines.push('');
  }

  const mappedEntries = entries.filter(e => e.coverageLevel !== 'unmapped');
  lines.push(`## 已映射功能地图明细（${mappedEntries.length} 项）`);
  lines.push('');
  lines.push('| # | 用户入口 | 覆盖级别 | 已到达状态 (`visitedStates`) | 缺失状态 (`missingStates`) | MV3 E2E / 人工边界 |');
  lines.push('| ---: | --- | --- | --- | --- | --- |');
  for (const item of mappedEntries) {
    const visitedText = item.visitedStates.length ? item.visitedStates.map(s => `\`${s}\``).join(', ') : '—';
    const missingText = item.missingStates.length ? item.missingStates.map(s => `\`${s}\``).join(', ') : '—';
    const extraParts = [];
    if (item.mv3E2eScenarios.length) {
      extraParts.push('E2E: ' + item.mv3E2eScenarios.map(id => `\`${id}\``).join(', '));
    }
    if (item.manualSections.length) {
      extraParts.push('人工: ' + item.manualSections.map(m => `第 ${m.section} 节`).join(', '));
    }
    lines.push(
      `| ${item.index} | ${escapeCell(item.entry)} | ${formatLevelBadge(item)} | ${escapeCell(visitedText)} | ${escapeCell(missingText)} | ${escapeCell(extraParts.join('；') || '—')} |`,
    );
  }
  lines.push('');

  const unmappedEntries = entries.filter(e => e.coverageLevel === 'unmapped');
  lines.push(`<details>`);
  lines.push(`<summary>未映射至 Bombadil / MV3 E2E 的功能入口（${unmappedEntries.length} 项，目前由单测/CLI 覆盖）</summary>`);
  lines.push('');
  lines.push('| # | 用户入口 | 既有验证入口 |');
  lines.push('| ---: | --- | --- |');
  for (const item of unmappedEntries) {
    const refs = item.verificationRefs.length
      ? item.verificationRefs.map(r => `\`${r.label}\``).join(', ')
      : '—';
    lines.push(`| ${item.index} | ${escapeCell(item.entry)} | ${escapeCell(refs)} |`);
  }
  lines.push('');
  lines.push('</details>');
  lines.push('');

  const missingScenarios = Object.entries(scenarios).filter(([, s]) => s.executedCases.length === 0).map(([k]) => k);
  if (missingScenarios.length > 0) {
    lines.push(`> 注：本次未包含以下 Bombadil 场景的运行产物：${missingScenarios.map(s => `\`${s}\``).join(', ')}。`);
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export async function generateFeatureMapReport({
  inputDirs = [],
  outputDir = '',
  e2eReportPath = '',
  featureMapPath = DEFAULT_FEATURE_MAP_PATH,
  nativeAcceptancePath = DEFAULT_NATIVE_ACCEPTANCE_PATH,
  mv3ScenariosPath = DEFAULT_MV3_SCENARIOS_PATH,
  stepSummaryPath = '',
  strict = false,
} = {}) {
  const [featureMapMd, nativeMd, mv3Source] = await Promise.all([
    readFile(featureMapPath, 'utf8'),
    readFile(nativeAcceptancePath, 'utf8').catch(() => ''),
    readFile(mv3ScenariosPath, 'utf8').catch(() => ''),
  ]);
  const featureRows = parseFeatureMapMarkdown(featureMapMd);
  const nativeAcceptanceSections = nativeMd ? parseNativeAcceptanceSections(nativeMd) : null;
  const parsedMv3Ids = mv3Source ? parseMv3ScenarioIdsFromSource(mv3Source) : [];
  const mv3ScenarioIds = parsedMv3Ids.length ? parsedMv3Ids : MV3_E2E_SCENARIO_IDS;

  const bombadilCases = await discoverBombadilReports(inputDirs);
  const e2eReport = e2eReportPath ? await loadMv3E2eReport(e2eReportPath) : null;

  const report = buildFeatureMapCoverageReport({
    featureRows,
    bombadilCases,
    e2eReport,
    mv3ScenarioIds,
    nativeAcceptanceSections,
  });
  const markdown = renderFeatureMapCoverageMarkdown(report);

  let jsonPath = '';
  let markdownPath = '';
  const targetDir = outputDir ? resolve(outputDir) : (inputDirs[0] ? resolve(inputDirs[0]) : '');
  if (targetDir) {
    await mkdir(targetDir, { recursive: true });
    jsonPath = join(targetDir, 'feature-map-coverage.json');
    markdownPath = join(targetDir, 'feature-map-coverage.md');
    await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    await writeFile(markdownPath, markdown, 'utf8');
  }

  if (stepSummaryPath) {
    await appendFile(stepSummaryPath, `${markdown}\n`, 'utf8');
  }

  if (strict && !report.indexValidation.ok) {
    throw new Error(`Feature map coverage index drift detected:\n${report.indexValidation.errors.join('\n')}`);
  }

  return { report, markdown, jsonPath, markdownPath };
}

export function parseReportCliArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      input: { type: 'string', multiple: true },
      output: { type: 'string' },
      'e2e-report': { type: 'string' },
      'feature-map': { type: 'string' },
      'step-summary': { type: 'string' },
      strict: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const inputDirs = (values.input || []).flatMap(v => v.split(',').map(s => s.trim()).filter(Boolean));
  return {
    inputDirs,
    outputDir: values.output || '',
    e2eReportPath: values['e2e-report'] || '',
    featureMapPath: values['feature-map'] ? resolve(values['feature-map']) : DEFAULT_FEATURE_MAP_PATH,
    stepSummaryPath: values['step-summary'] || '',
    strict: Boolean(values.strict),
  };
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const opts = parseReportCliArgs();
  const { report, jsonPath, markdownPath } = await generateFeatureMapReport(opts);
  const s = report.summary;
  console.log(
    `Feature-map coverage: ${s.bombadilRequiredStates.visited}/${s.bombadilRequiredStates.total} Bombadil states visited, ` +
    `${s.byCoverageLevel.covered} covered, ${s.byCoverageLevel.partial} partial, ${s.byCoverageLevel.missing} missing, ` +
    `${s.byCoverageLevel['e2e-covered']} e2e-covered, ${s.byCoverageLevel['manual-only']} manual-only, ${s.byCoverageLevel.unmapped} unmapped ` +
    `(total ${s.totalFeatureEntries} entries).`,
  );
  if (jsonPath) console.log('JSON:', jsonPath);
  if (markdownPath) console.log('Markdown:', markdownPath);
  if (!report.indexValidation.ok) {
    console.error('Index drift errors:\n' + report.indexValidation.errors.join('\n'));
    if (opts.strict) process.exitCode = 1;
  }
}
