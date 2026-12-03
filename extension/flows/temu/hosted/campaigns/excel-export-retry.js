// Called only after a complete, explicitly missing-file observation on the initial native export.
// The browser callback rechecks the original selection and owns the single-use regeneration guard.
export async function recoverTemuTemplateExport({ read, regenerate, waitForFile, uploadStarted, signal,
  reportProgress, tabId, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const fail = message => new Error(message, { cause: 'template-export' });
  function beforeExport() {
    signal?.throwIfAborted();
    if (uploadStarted() !== false) throw fail('当前页面已进入文件上传阶段，已保留页面。');
  }
  async function readOriginal() {
    beforeExport();
    const file = await read();
    if (file?.ok && ['captured', 'source-too-large', 'export-rejected'].includes(file.state)) return file;
    if (!file?.ok || file.state !== 'waiting-download')
      throw fail('原模板下载状态已变化，已保留当前页面。');
    return null;
  }
  let file = await readOriginal();
  if (file) return file;
  await reportProgress?.();
  // Concurrent countries can time out together. Spread only the optional second native request.
  await delay(1_000 + ((Number.isSafeInteger(tabId) && tabId >= 0 ? tabId : 0) % 7) * 1_000);
  file = await readOriginal();
  if (file) return file;
  beforeExport();
  const requested = await regenerate();
  if (!requested?.ok) throw fail(requested?.reason || '原模板范围无法核实，已保留页面。');
  return await waitForFile(150_000);
}
