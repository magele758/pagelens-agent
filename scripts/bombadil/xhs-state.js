const OUTREACH_IDS = [
  'xhs-outreach-title',
  'xhs-policy-tier',
  'xhs-policy-summary',
  'xhs-quota-status',
  'xhs-channel',
  'xhs-exec-mode',
  'xhs-real-send-toggle',
  'xhs-dry-run-hint',
  'xhs-live-warning',
  'xhs-live-confirm',
  'xhs-templates',
  'xhs-safety-check',
  'xhs-run-outreach',
  'xhs-stop-outreach',
  'xhs-outreach-preview',
  'xhs-fill-dm-draft',
];

function rowScore(row) {
  const match = (row?.textContent || '').match(/(\d+)\s*分/);
  return match ? Number(match[1]) : 0;
}

function rowAgrees(row, filter) {
  const tier = row.querySelector('[data-intent]')?.dataset.intent || '';
  if (!filter || filter === 'all') return true;
  if (filter === 'qualified') return tier !== 'irrelevant';
  if (filter === 'signaled') return rowScore(row) > 0;
  return tier === filter;
}

export function readXhs({ document }) {
  const get = id => document.getElementById(id);
  const dialog = get('xhs-lead-dialog');
  const dialogOpen = Boolean(dialog?.open);
  const summary = get('xhs-summary')?.textContent || '';
  const list = get('xhs-lead-list');
  const listText = list?.textContent || '';
  const leadsReady = dialogOpen && /潜在用户|当前筛选没有/.test(summary);
  const lead0 = get('xhs-lead-select-0');
  const lead1 = get('xhs-lead-select-1');
  const lead2 = get('xhs-lead-select-2');
  const checkedIndices = [lead0, lead1, lead2].flatMap((el, idx) => (el?.checked ? [idx] : []));
  const filter = get('xhs-intent-filter')?.value || '';
  const rows = [...(list?.querySelectorAll('.xhs-lead') || [])];
  const insight = get('xhs-ai-summary');
  const insightText = insight && !insight.hidden ? (insight.textContent || '') : '';
  const suggested = document.querySelector('#xhs-hot-topics button.xhs-suggested');
  const statusText = get('xhs-status')?.textContent || '';
  const stopVisible = Boolean(get('xhs-stop') && !get('xhs-stop').hidden);

  let telemetry = {
    externalFetchCount: 0,
    ledgerWriteCount: 0,
    crmUploadCount: 0,
    exportedJsonCount: 0,
    exportedCsvCount: 0,
  };
  try {
    const raw = document.documentElement.dataset.fixtureXhs;
    if (raw) telemetry = { ...telemetry, ...JSON.parse(raw) };
  } catch { /* ignore */ }

  const noOutreachControls = OUTREACH_IDS.every(id => !get(id));
  const zeroExternal = telemetry.externalFetchCount === 0 && telemetry.ledgerWriteCount === 0;
  const filterAgrees = !dialogOpen || rows.every(row => rowAgrees(row, filter));
  const ready = Boolean(document.querySelector('#msgs .msg.bot[data-msg-id]'));

  return {
    ready,
    dialogOpen,
    leadsReady,
    summary,
    listText,
    checkedIndices,
    onlyA: checkedIndices.length === 1 && checkedIndices[0] === 0,
    filter,
    insightText,
    suggestedText: suggested?.textContent || '',
    statusText,
    stopVisible,
    hasLeadA: Boolean(lead0),
    hasLeadB: Boolean(lead1),
    hasLeadC: Boolean(lead2),
    crmBadge: Boolean(list?.querySelector('.xhs-crm-badge')?.textContent?.includes('已入 CRM')),
    exportedJson: (telemetry.exportedJsonCount || 0) > 0,
    exportedCsv: (telemetry.exportedCsvCount || 0) > 0,
    telemetry,
    noOutreachControls,
    zeroExternal,
    filterAgrees,
  };
}
