const FORBIDDEN_BOUND_TOKENS = ['Missing XL', 'SHP-MISS-XL', '缺失色', 'MISSING-SKU-999', 'JP-SKU-MISSING'];

export function readMarketplace({ document }) {
  const get = id => document.getElementById(id);
  const visible = el => !!el && !el.closest('.hidden,[hidden]');
  const openDialogs = [...document.querySelectorAll('dialog[open]')].map(d => d.id || d.className);
  const openDialog = openDialogs[0] || '';
  const dialogAgrees = openDialogs.length <= 1;

  let telemetry = {
    externalFetchCount: 0,
    shopeeSubmitCount: 0,
    shopeeBlockedSkuCount: 0,
    temuSubmitCount: 0,
    temuBlockedSkuCount: 0,
    hostedRunCount: 0,
    hostedRetryCount: 0,
    tiktokSubmitCount: 0,
    tiktokBlockedSkuCount: 0,
    mxApprovalCancelCount: 0,
    productSaveCount: 0,
    boundSkus: { shopee: [], temu: [], tiktok: [] },
    lastTiktokError: '',
  };
  try {
    const raw = document.documentElement.dataset.fixtureMarketplace;
    if (raw) telemetry = JSON.parse(raw);
  } catch { /* ignore */ }

  const allBound = [
    ...(telemetry.boundSkus?.shopee || []),
    ...(telemetry.boundSkus?.temu || []),
    ...(telemetry.boundSkus?.tiktok || []),
  ];
  const boundSkusValid = allBound.every(entry => !FORBIDDEN_BOUND_TOKENS.some(bad => entry.includes(bad)));

  // Temu per-product notes isolation check
  const temuDialog = get('temu-listing-dialog');
  const temuOpen = Boolean(temuDialog?.open);
  const temuProduct = get('temu-product-item-value')?.textContent || '';
  const temuSite = get('temu-listing-site-value')?.textContent || '';
  const temuCategory = get('temu-listing-category-value')?.textContent || '';
  const temuNotes = get('temu-product-notes')?.value || '';
  const temuDirectorySummary = get('temu-directory-summary')?.textContent || '';
  const temuRunDisabled = Boolean(temuDialog?.querySelector('[data-action="run"]')?.disabled);
  const temuStopVisible = Boolean(temuDialog?.querySelector('[data-action="stop"]') && !temuDialog.querySelector('[data-action="stop"]').hidden);
  const temuIssuesText = get('temu-listing-issues')?.textContent || '';
  const temuNotesIsolated = !temuOpen || (
    (temuProduct !== 'Temu Insulated Bottle' || !temuNotes.includes('MAT-GRN-6MM')) &&
    (temuProduct !== 'Temu Yoga Mat' || !temuNotes.includes('BOTTLE-BLK-500')) &&
    (temuProduct !== 'Temu Bad SKU Mug' || (!temuNotes.includes('BOTTLE-BLK-500') && !temuNotes.includes('MAT-GRN-6MM')))
  );

  // Shopee dialog state
  const ptcDialog = get('ptc-flow-dialog');
  const ptcOpen = Boolean(ptcDialog?.open);
  const ptcManual = get('ptc-manual-directory')?.value || '';
  const ptcConcurrency = get('ptc-batch-concurrency')?.value || '';
  const ptcStatus = get('ptc-batch-status')?.textContent || '';
  const ptcJobsText = get('ptc-batch-jobs')?.textContent || '';
  const ptcStartDisabled = Boolean(get('ptc-batch-start')?.disabled);
  const ptcStopVisible = Boolean(get('ptc-batch-stop') && !get('ptc-batch-stop').hidden);

  // Temu Hosted state
  const hostedDialog = get('temu-hosted-dialog');
  const hostedOpen = Boolean(hostedDialog?.open);
  const hostedForm = hostedDialog?.querySelector('form');
  const hostedMargin = hostedForm?.elements?.namedItem('marginPct')?.value || '';
  const hostedRoot = hostedForm?.elements?.namedItem('root')?.value || '';
  const hostedPrice = hostedForm?.elements?.namedItem('term-price')?.value || '';
  const hostedApproved = Boolean(hostedForm?.elements?.namedItem('approved')?.checked);
  const hostedRunDisabled = Boolean(hostedDialog?.querySelector('button[type="submit"][value="run"]')?.disabled);
  const hostedDetail = hostedDialog?.querySelector('[data-ui="detail"]')?.textContent || '';

  // Product Capture / Library state
  const captureDialog = get('product-capture-dialog');
  const captureOpen = Boolean(captureDialog?.open);
  const captureSummary = get('product-capture-summary')?.textContent || '';
  const captureStatus = get('product-capture-status')?.textContent || '';

  // Chat / Settings / TikTok MX state
  const views = ['chat', 'history', 'settings', 'review'].filter(name => visible(get('view-' + name)));
  const view = views[0] || '';
  const composerValue = get('input')?.value || '';
  const sendIsStop = get('btn-send')?.textContent === '■';
  const msgsText = get('msgs')?.textContent || '';
  const settingsBasic = view === 'settings' && !get('settings-basic')?.hidden;
  const mxApprovalOpen = Boolean(get('settings-group-mx-approval')?.open);
  const mxPendingCount = document.querySelectorAll('#mx-approval-pending button').length;
  const fixtureTabId = Number(document.documentElement.dataset.fixtureTabId || 19);

  // Duplicate submit invariants: every single-run submit endpoint must execute at most once for its single-submit phase.
  const noDuplicateSubmits =
    telemetry.shopeeSubmitCount <= 1 &&
    telemetry.temuSubmitCount <= 1 &&
    telemetry.hostedRunCount <= 1 &&
    telemetry.tiktokSubmitCount <= 1 &&
    telemetry.mxApprovalCancelCount <= 1;

  const ready = Boolean(document.querySelector('#msgs .msg.bot[data-msg-id]'));

  return {
    ready,
    view,
    openDialog,
    dialogAgrees,
    fixtureTabId,
    telemetry,
    zeroExternalFetch: telemetry.externalFetchCount === 0,
    boundSkusValid,
    noDuplicateSubmits,
    temuNotesIsolated,
    temuOpen,
    temuProduct,
    temuSite,
    temuCategory,
    temuNotes,
    temuDirectorySummary,
    temuRunDisabled,
    temuStopVisible,
    temuIssuesText,
    ptcOpen,
    ptcManual,
    ptcConcurrency,
    ptcStatus,
    ptcJobsText,
    ptcStartDisabled,
    ptcStopVisible,
    hostedOpen,
    hostedMargin,
    hostedRoot,
    hostedPrice,
    hostedApproved,
    hostedRunDisabled,
    hostedDetail,
    captureOpen,
    captureSummary,
    captureStatus,
    composerValue,
    sendIsStop,
    msgsText,
    settingsBasic,
    mxApprovalOpen,
    mxPendingCount,
    shopeeSwitchedPlatform: document.documentElement.dataset.bombadilShopeeSwitched === '1',
  };
}
