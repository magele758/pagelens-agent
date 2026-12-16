// Runs in a fresh, shop-checked Seller Center tab. Only the site's own blank
// category XLSX is captured. Never inspect the user's Downloads directory.
export async function templatePage({ origin, name, path }) {
  const all = (sel, root = document) => [...root.querySelectorAll(sel)].filter(e => e.getClientRects().length);
  const label = e => e?.innerText?.replace(/\s+/g, ' ').trim();
  const single = values => values.length === 1 ? values[0] : null;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  function guard() {
    const url = new URL(location.href);
    const nav = document.querySelector('#navbar') || document.querySelector('header');
    const names = new Set(nav && all('[class*="shop-name" i],[class*="seller-name" i],[class*="ub-trigger" i] [class*="ub-text" i]', nav).map(label).filter(Boolean));
    if (url.origin !== origin || url.pathname !== '/product/batch/publish' ||
        (url.searchParams.get('shop_region') || (url.hostname === 'seller-mx.tiktok.com' ? 'MX' : '')) !== 'MX' ||
        names.size !== 1 || !names.has(name) || all('[role=dialog][aria-modal=true]').length)
      throw Error('店铺或页面已变化，已停止读取模板。');
  }
  async function wait(find, hint) {
    for (let i = 0; i < 35; i++) {
      guard();
      const target = find();
      if (target) return target;
      await pause(160);
    }
    throw Error(hint);
  }
  const input = () => single(all('input.core-cascader-view-input'));
  const closeMenu = () => {
    for (const type of ['mousedown', 'mouseup', 'click']) document.body.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  };
  try {
    guard();
    if (!input()) (await wait(() => all('[role=button],.pulse-collapse-item-header-title')
      .find(e => /下载模板|Download template|Descargar plantilla/i.test(label(e))), '没有找到下载模板入口。')).click();
    (await wait(input, '没有找到类目选择框。')).click();
    for (let i = 0; i < path.length; i++) {
      const item = await wait(() => {
        const list = all('.core-cascader-list')[i];
        return list && single(all('.core-cascader-list-item-label', list).filter(e => label(e) === path[i]));
      }, '找不到唯一类目「' + path[i] + '」，请核对平台类目路径。');
      const li = item.closest('li');
      if (li?.getAttribute('aria-disabled') === 'true') throw Error('该类目暂不可用。');
      if (i < path.length - 1) item.click();
      else {
        const checkbox = li?.querySelector('label[data-tid=m4b_checkbox]');
        if (!checkbox || checkbox.getAttribute('aria-disabled') === 'true') throw Error('请选择末级类目。');
        checkbox.click();
      }
      await pause(280);
    }
    closeMenu();
    await wait(() => document.body.innerText.includes(path.join(' - ')), '类目路径未核实。');
    // Limit the template to generic, unbranded products. This does not modify any listing.
    (await wait(() => all('.core-input-tag')[0]?.closest('.core-select'), '请选择品牌。')).click();
    const brand = await wait(() => all('div,span,li').reverse().find(e => /^(无品牌|No brand|Sin marca)$/i.test(label(e))), '未找到无品牌模板。');
    brand.click();
    closeMenu();
    const button = await wait(() => single(all('button').filter(e => !e.disabled &&
      /^(下载模板|Download template|Descargar plantilla)$/i.test(label(e)))), '该类目无法自动下载，请查看品牌或资质要求。');
    return await new Promise((resolve, reject) => {
      function cleanup() { clearTimeout(timer); document.removeEventListener('click', capture, true); }
      const timer = setTimeout(() => { cleanup(); reject(Error('未收到平台模板。')); }, 24000);
      async function capture(event) {
        const link = event.target.closest('a[download]');
        if (!link?.href.startsWith('blob:' + origin + '/') || !/template\.xlsx$/i.test(link.download)) return;
        event.preventDefault();
        try {
          guard();
          const blob = await (await fetch(link.href)).blob();
          if (!blob.size || blob.size > 5 * 1024 * 1024) throw Error('模板大小异常。');
          const reader = new FileReader();
          reader.onload = () => { cleanup(); resolve({ filename: link.download, data: reader.result.split(',')[1] }); };
          reader.onerror = () => { cleanup(); reject(Error('无法读取模板。')); };
          reader.readAsDataURL(blob);
        } catch { cleanup(); reject(Error('平台模板读取失败。')); }
      }
      document.addEventListener('click', capture, true);
      button.click();
    });
  } catch (error) { return { error: error.message }; }
}
