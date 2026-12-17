import { dailySources } from '../../flows/daily-operations/catalog.js';
import { executeCollect, selectReadActions } from './collect.js';

const concurrency = 3;
const maxMetrics = Object.values(dailySources).reduce((count, source) => count + source.sections.length, 0);
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;

function validatedJobs(params) {
  const { platform, day, collections } = params || {};
  if (platform !== 'temu' || typeof day !== 'string' || !datePattern.test(day) ||
      !Array.isArray(collections) || !collections.length || collections.length > maxMetrics) {
    throw Error('每日运营采集配置无效。');
  }
  const requested = new Set();
  return collections.map(({ groupId, platform, site, metrics, startDay, endDay }) => {
    const fangguo = groupId === 'fangguo' && platform === 'fangguo' && site === undefined &&
      startDay === day && endDay === day;
    const temu = platform === 'temu' && ['global', 'eu'].includes(site) && groupId === 'temu-' + site &&
      startDay === undefined && endDay === undefined;
    if (!fangguo && !temu) throw Error('每日运营采集来源和日期不匹配。');
    const job = { platform, site, metrics, startDay, endDay };
    const actions = selectReadActions(job);
    if (actions.length !== 1) throw Error('请按已验证的数据页面分别采集。');
    for (const metric of metrics) {
      const ref = groupId + ':' + metric;
      if (requested.has(ref) || requested.size >= maxMetrics) throw Error('每日运营采集项目重复或超出范围。');
      requested.add(ref);
    }
    return { groupId, source: actions[0].source, job };
  });
}

export async function executeDailyOperations(params, { signal, approved }, { api, collect = executeCollect } = {}) {
  if (approved !== true) throw Error('请确认要采集的每日运营项目。');
  const jobs = validatedJobs(params);
  const results = Array(jobs.length);
  // Sections and date filters of the same seller list can be shared by tabs.
  const bySource = new Map();
  for (const [index, { groupId, source }] of jobs.entries()) {
    const key = groupId + ':' + source;
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(index);
  }
  const sourceGroups = [...bySource.values()];
  let next = 0;
  async function read(index) {
    signal.throwIfAborted();
    const { groupId, job } = jobs[index];
    try {
      const reply = await collect(job, { signal, includeMetricValues: true, ...(api && { api }) });
      const metrics = new Map((reply.data?.metrics || []).map(row => [row.metric, row]));
      results[index] = job.metrics.map(metric => ({
        ...(metrics.get(metric) || { complete: false, message: '未收到这一项的采集结果。' }), metric, groupId,
      }));
    } catch (error) {
      signal.throwIfAborted();
      results[index] = job.metrics.map(metric => ({
        metric, groupId, complete: false, code: error.code || 'read-failed',
        message: error.message || '此项未完整读取。',
      }));
    }
  }
  async function worker() {
    while (next < sourceGroups.length) {
      for (const index of sourceGroups[next++]) await read(index);
    }
  }
  const lanes = await Promise.allSettled(Array.from({ length: Math.min(concurrency, sourceGroups.length) }, worker));
  signal.throwIfAborted();
  const failure = lanes.find(lane => lane.status === 'rejected');
  if (failure) throw failure.reason;
  const metrics = results.flat();
  return {
    status: metrics.every(metric => metric.complete === true) ? 'completed' : 'needs_review',
    data: { metrics },
  };
}
