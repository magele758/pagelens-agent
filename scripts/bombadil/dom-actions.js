import { getFingerprint, registerCustomAction } from '@antithesishq/bombadil/browser';

function describeElement(el) {
  if (!el) return 'null';
  const tag = el.tagName ? el.tagName.toLowerCase() : String(el);
  const id = el.id ? '#' + el.id : '';
  const cls = typeof el.className === 'string' && el.className.trim()
    ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
    : '';
  return tag + id + cls;
}

function isHitMatch(target, hit) {
  if (!hit) return false;
  if (hit === target || target.contains(hit)) return true;
  if (target.labels) {
    for (const label of target.labels) {
      if (hit === label || label.contains(hit)) return true;
    }
  }
  return false;
}

export function probePointerTarget(document, window, el) {
  if (!el || !el.isConnected || el.disabled || el.closest('.hidden,[hidden]')) {
    return { visible: false, inViewport: false, hit: false, occluded: false, x: null, y: null, occluder: null };
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
    return { visible: false, inViewport: false, hit: false, occluded: false, x: null, y: null, occluder: null };
  }
  const rect = el.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) {
    return { visible: false, inViewport: false, hit: false, occluded: false, x: null, y: null, occluder: null };
  }
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(vw, rect.right);
  let bottom = Math.min(vh, rect.bottom);

  let node = el;
  while (node && node !== document.body && node !== document.documentElement) {
    const nodeStyle = node === el ? style : window.getComputedStyle(node);
    if (nodeStyle.position === 'fixed' || (node.tagName === 'DIALOG' && node.open)) break;
    const parent = node.parentElement;
    if (!parent || parent === document.body || parent === document.documentElement) break;
    const ps = window.getComputedStyle(parent);
    const clipsX = ps.overflowX === 'hidden' || ps.overflowX === 'auto' || ps.overflowX === 'scroll' || ps.overflowX === 'clip';
    const clipsY = ps.overflowY === 'hidden' || ps.overflowY === 'auto' || ps.overflowY === 'scroll' || ps.overflowY === 'clip';
    if (clipsX || clipsY) {
      const pr = parent.getBoundingClientRect();
      if (clipsX) {
        const clipLeft = pr.left + (parent.clientLeft || 0);
        const clipRight = parent.clientWidth > 0 ? Math.min(pr.right, clipLeft + parent.clientWidth) : pr.right;
        left = Math.max(left, clipLeft);
        right = Math.min(right, clipRight);
      }
      if (clipsY) {
        const clipTop = pr.top + (parent.clientTop || 0);
        const clipBottom = parent.clientHeight > 0 ? Math.min(pr.bottom, clipTop + parent.clientHeight) : pr.bottom;
        top = Math.max(top, clipTop);
        bottom = Math.min(bottom, clipBottom);
      }
    }
    node = parent;
  }

  const minHitW = Math.min(4, rect.width);
  const minHitH = Math.min(4, rect.height);
  if (right - left < minHitW || bottom - top < minHitH) {
    return { visible: true, inViewport: false, hit: false, occluded: false, x: null, y: null, occluder: null };
  }

  const x = Math.round(((left + right) / 2) * 10) / 10;
  const y = Math.round(((top + bottom) / 2) * 10) / 10;
  const topEl = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : el;
  const hit = isHitMatch(el, topEl);
  return {
    visible: true,
    inViewport: true,
    hit,
    occluded: !hit,
    x,
    y,
    occluder: hit ? null : describeElement(topEl),
  };
}

export function collectPointerControls(document, window, selectors) {
  return selectors.flatMap(selector => [...document.querySelectorAll(selector)].flatMap((el, index) => {
    const probe = probePointerTarget(document, window, el);
    if (!probe.visible) return [];
    return [{
      selector,
      index,
      id: el.id || '',
      text: (el.textContent || '').trim().slice(0, 80),
      ...probe,
      fingerprint: probe.hit ? getFingerprint(el) : null,
    }];
  }));
}

export const scrollControlIntoView = registerCustomAction('scrollControlIntoView', async (document, _window, selector, index) => {
  const control = document.querySelectorAll(selector)[index];
  if (!control || control.disabled || control.closest('.hidden,[hidden]')) {
    throw Error('Unavailable control: ' + selector);
  }
  control.scrollIntoView?.({ block: 'center', inline: 'nearest' });
});

export function pointerAction(control) {
  if (!control) return null;
  if (control.hit && control.fingerprint) {
    return { Click: { fingerprint: control.fingerprint, point: { x: control.x, y: control.y } } };
  }
  if (control.visible && !control.inViewport) {
    return scrollControlIntoView(control.selector, control.index);
  }
  return null;
}

export const choose = registerCustomAction('chooseControl', async (document, window, selector, index) => {
  const control = document.querySelectorAll(selector)[index];
  if (!control || control.disabled || control.closest('.hidden,[hidden]')) {
    throw Error('Unavailable control: ' + selector);
  }
  control.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  const rect = control.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) throw Error('Zero-sized control: ' + selector);
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(vw, rect.right);
  const bottom = Math.min(vh, rect.bottom);
  if (right - left < 1 || bottom - top < 1) throw Error('Off-viewport control: ' + selector);
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  if (typeof document.elementFromPoint === 'function') {
    const topEl = document.elementFromPoint(x, y);
    const hit = !!topEl && (topEl === control || control.contains(topEl) ||
      (control.labels && [...control.labels].some(l => l === topEl || l.contains(topEl))));
    if (!hit) {
      throw Error('Occluded control: ' + selector + ' covered by ' + (topEl?.id || topEl?.tagName || 'null'));
    }
  }
  const init = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, buttons: 1 };
  if (typeof window.PointerEvent === 'function') {
    control.dispatchEvent(new window.PointerEvent('pointerdown', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  }
  control.dispatchEvent(new window.MouseEvent('mousedown', init));
  control.focus();
  if (typeof window.PointerEvent === 'function') {
    control.dispatchEvent(new window.PointerEvent('pointerup', { ...init, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  }
  control.dispatchEvent(new window.MouseEvent('mouseup', { ...init, buttons: 0 }));
  control.dispatchEvent(new window.MouseEvent('click', { ...init, buttons: 0 }));
});

export const enter = registerCustomAction('changeField', async (document, window, id, value) => {
  const el = document.getElementById(id);
  if (!el || el.disabled || el.closest('.hidden,[hidden]')) throw Error('Unavailable field: ' + id);
  el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  const rect = el.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) throw Error('Zero-sized field: ' + id);
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(vw, rect.right);
  const bottom = Math.min(vh, rect.bottom);
  if (right - left < 1 || bottom - top < 1) throw Error('Off-viewport field: ' + id);
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  if (typeof document.elementFromPoint === 'function') {
    const topEl = document.elementFromPoint(x, y);
    const hit = !!topEl && (topEl === el || el.contains(topEl) ||
      (el.labels && [...el.labels].some(l => l === topEl || l.contains(topEl))));
    if (!hit) {
      throw Error('Occluded field: #' + id + ' covered by ' + (topEl?.id || topEl?.tagName || 'null'));
    }
  }
  el.focus();
  el.value = value;
  el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});
