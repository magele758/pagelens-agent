const LEAD_A_MARKERS = [
  '安娜运营',
  '跨境铺货广告投放避坑清单',
  'LeadA专属理由',
  '单次点击偏贵',
  'LeadA定制演练文案',
];

const LEAD_B_MARKERS = [
  '小林上架',
  '新手跨境多SKU上架表格整理心得',
  'LeadB专属理由',
  '逐项核对规格',
];

export function readXhs({ document }) {
  const get = id => document.getElementById(id);
  const dialog = get('xhs-lead-dialog');
  const dialogOpen = Boolean(dialog?.open);
  const lead0 = get('xhs-lead-select-0');
  const lead1 = get('xhs-lead-select-1');
  const lead2 = get('xhs-lead-select-2');
  const leadsReady = Boolean(lead0 && lead1 && lead2);
  const checkedIndices = [lead0, lead1, lead2].flatMap((el, idx) => (el?.checked ? [idx] : []));
  const onlyA = checkedIndices.length === 1 && checkedIndices[0] === 0;
  const onlyB = checkedIndices.length === 1 && checkedIndices[0] === 1;
  const onlyC = checkedIndices.length === 1 && checkedIndices[0] === 2;

  const preview = get('xhs-outreach-preview');
  const previewVisible = Boolean(preview && !preview.hidden);
  const previewText = preview?.textContent || '';
  const hasDraftButton = Boolean(get('xhs-fill-dm-draft'));
  const channel = get('xhs-channel')?.value || '';
  const tier = get('xhs-policy-tier')?.value || '';
  const templatesValue = get('xhs-templates')?.value || '';
  const safetyError = Boolean(get('xhs-safety-check')?.hasAttribute('data-error'));
  const runBtn = get('xhs-run-outreach');
  const runDisabled = Boolean(runBtn?.disabled);
  const realSendChecked = Boolean(get('xhs-real-send-toggle')?.checked);
  const liveConfirmChecked = Boolean(get('xhs-live-confirm')?.checked);
  const execMode = get('xhs-exec-mode')?.value || '';
  const execModeDisabled = Boolean(get('xhs-exec-mode')?.disabled);
  const stopVisible = Boolean(get('xhs-stop-outreach') && !get('xhs-stop-outreach').hidden);

  let telemetry = {
    realSendCount: 0,
    externalFetchCount: 0,
    ledgerWriteCount: 0,
    crmOutcomeWriteCount: 0,
    draftPrefillCount: 0,
    prefilledHistory: [],
  };
  try {
    const raw = document.documentElement.dataset.fixtureXhs;
    if (raw) telemetry = JSON.parse(raw);
  } catch { /* ignore */ }

  const zeroRealSend =
    telemetry.realSendCount === 0 &&
    telemetry.externalFetchCount === 0 &&
    telemetry.ledgerWriteCount === 0 &&
    telemetry.crmOutcomeWriteCount === 0;

  const hasLeadAMarker = LEAD_A_MARKERS.some(token => previewText.includes(token));
  const hasLeadBMarker = LEAD_B_MARKERS.some(token => previewText.includes(token));
  const isBusyNotice = /正在生成演练计划|正在核对工作流|正在按频控执行/.test(previewText);

  const noStaleLeadCopyLeak = !dialogOpen || !previewVisible || isBusyNotice || (
    (!onlyA || !hasLeadBMarker) &&
    (!onlyB || !hasLeadAMarker) &&
    (!onlyC || (!hasLeadAMarker && !hasLeadBMarker))
  );

  const draftButtonMatchesSelection = !hasDraftButton || (
    dialogOpen &&
    checkedIndices.length === 1 &&
    channel === 'dm' &&
    !realSendChecked &&
    (!onlyA || (previewText.includes('安娜运营') && !hasLeadBMarker)) &&
    (!onlyB || (previewText.includes('小林上架') && !hasLeadAMarker))
  );

  const hasSensitiveInput = /微信|vx|138\d{8}|https?:\/\//iu.test(templatesValue);
  const sensitiveGuardAgrees = !dialogOpen || !hasSensitiveInput || (
    safetyError && runDisabled && !hasDraftButton
  );

  const liveSendGuardAgrees = !dialogOpen || (
    (realSendChecked || (execModeDisabled && execMode === 'prefill_only')) &&
    (!realSendChecked || liveConfirmChecked || runDisabled)
  );

  const ready = Boolean(document.querySelector('#msgs .msg.bot[data-msg-id]'));

  return {
    ready,
    dialogOpen,
    leadsReady,
    checkedIndices,
    onlyA,
    onlyB,
    onlyC,
    previewVisible,
    previewText,
    hasDraftButton,
    channel,
    tier,
    templatesValue,
    safetyError,
    runDisabled,
    realSendChecked,
    liveConfirmChecked,
    execMode,
    execModeDisabled,
    stopVisible,
    telemetry,
    zeroRealSend,
    noStaleLeadCopyLeak,
    draftButtonMatchesSelection,
    sensitiveGuardAgrees,
    liveSendGuardAgrees,
    sawCustomLeadA: document.documentElement.dataset.bombadilSawCustomLeadA === '1',
  };
}
