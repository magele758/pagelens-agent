// chrome.scripting.executeScript 直接序列化此函数。这里只处理网页版独立私信页，不与实发共用执行器。
export async function prefillXhsChatDraft({
  targetUserId, targetNickname, message, probeOnly = false, timeoutMs = 8000,
} = {}) {
  const fail = error => ({ ok: false, sent: false, error });
  if (typeof targetUserId !== "string" || !/^[a-zA-Z0-9]+$/u.test(targetUserId)
    || typeof targetNickname !== "string" || !targetNickname.trim()) return fail("缺少目标用户 ID 或昵称。");
  if (typeof message !== "string" || !message.trim()) return fail("私信草稿为空。");
  if (typeof document === "undefined" || !document.defaultView) return fail("无法读取小红书私信页。");

  const view = document.defaultView;
  const expectedUrl = `https://www.xiaohongshu.com/chat?openUid=${targetUserId}`;
  const pause = ms => new Promise(resolve => view.setTimeout(resolve, ms));
  const visible = el => {
    if (el.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    for (let p = el; p; p = p.parentElement) {
      const css = view.getComputedStyle(p);
      if (css.display === "none" || css.visibility === "hidden" || css.opacity === "0") return false;
    }
    return true;
  };
  const find = selector => [...document.querySelectorAll(selector)].filter(visible);
  const risk = (kind, code, reason) => ({ ...fail(reason), riskSignal: { kind, code, reason } });
  const inspect = () => {
    if (view.top !== view || view.location.href !== expectedUrl) return fail("私信地址与目标用户不一致。");
    if (document.hidden) return fail("私信页已切换到后台。");
    // 仅检查页面提示，避免把聊天历史或草稿里的关键词当成拦截。
    const notices = find(".toast, .red-toast, [role='alert'], [role='dialog'], .risk-tip, .mask");
    const text = [document.title, ...notices.map(el => el.textContent)].join("\n");
    if (find("#captcha, [class*='captcha'], iframe[src*='captcha'], .verify").length
      || /滑动验证|安全验证|安全限制|当前网络存在风险|访问异常|人机验证|请完成验证|拖动滑块|请输入验证码/u.test(text)) {
      return risk("captcha", "XHS_CAPTCHA", "小红书要求安全验证。");
    }
    if (find(".login-container, .login-modal, .login-modal-container").length || /扫码登录|请先登录|登录后/u.test(text)) {
      return risk("login", "XHS_LOGIN_REQUIRED", "请先登录小红书。");
    }
    if (/操作频繁|暂不接收消息|发送失败|访问过于频繁|请求过于频繁|访问频次异常|Too Many Requests|HTTP\s*429/iu.test(text)) {
      return risk("throttle", "XHS_THROTTLE", "小红书提示访问频繁或无法接收消息。");
    }

    const headers = find(".xhs-im-chat-window__header-name");
    const editors = find(".xhs-im-input-bar-editor[contenteditable='true']");
    if (headers.length > 1 || editors.length > 1) return fail("出现多个会话标题或私信输入框。");
    const [header] = headers;
    const [editor] = editors;
    const name = header?.textContent.trim();
    if (name && name !== targetNickname.trim()) return fail("当前会话昵称与目标用户不一致。");
    if (!name || !editor) return null;
    const headerChat = header.closest(".xhs-im-chat-window");
    const editorChat = editor.closest(".xhs-im-chat-window");
    if (headerChat && editorChat && headerChat !== editorChat) return fail("会话标题和输入框不在同一会话。");
    if ([header, editor].some(el => {
      const peer = el.closest("[data-peer-id]");
      return peer && peer.dataset.peerId !== targetUserId;
    })) return fail("当前会话 ID 与目标用户不一致。");
    if (editor.closest("[aria-disabled='true'], [aria-readonly='true'], [disabled], [readonly], form, [role='dialog']")) {
      return fail("私信输入框不可用。");
    }

    // 空白字符、表情图片等也可能是用户的草稿，不能只用 trim 判断。
    const unchanged = editor.textContent === message;
    if ((!unchanged && editor.textContent) || editor.querySelector(":not(br)")) {
      return fail("私信输入框已有其他草稿，已保留原文。");
    }
    return { header, editor, unchanged };
  };

  const timeout = Math.max(0, Math.min(Number(timeoutMs) || 0, 8000));
  const deadline = Date.now() + timeout;
  let previous;
  let state;
  for (;;) {
    state = inspect();
    if (state?.error) return state;
    if (state && (!timeout || (state.header === previous?.header && state.editor === previous.editor))) break;
    const left = deadline - Date.now();
    if (left <= 0) return fail("未能确认私信会话标题和输入框，请检查小红书页面。");
    previous = state;
    await pause(Math.min(100, left));
  }
  if (probeOnly) return { ok: true, ready: true, sent: false };

  const { editor, header, unchanged } = state;
  const sameTarget = next => next?.header === header && next.editor === editor;
  if (!unchanged) {
    editor.focus({ preventScroll: true });
    const focused = inspect();
    if (focused?.error) return focused;
    if (!sameTarget(focused) || document.activeElement !== editor || focused.unchanged) {
      return fail("聚焦时会话或草稿已变化，未写入。");
    }
    editor.textContent = message;
    view.getSelection()?.collapse(editor, editor.childNodes.length);
    editor.dispatchEvent(new view.InputEvent("input", { bubbles: true, inputType: "insertText", data: message }));
  }
  // 等待站点处理 input 并完成重绘，不重写被清空或被替换的输入框。
  await pause(160);
  const result = inspect();
  if (result?.error) return result;
  if (!sameTarget(result) || !result.unchanged) return fail("私信会话或草稿回读不一致，请检查原页面。");
  return { ok: true, prefilled: true, unchanged, sent: false };
}
