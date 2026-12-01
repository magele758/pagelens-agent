function element(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function photo(item) {
  if (!item.image) return element("span", "hosted-no-photo", "暂无主图");
  const img = element("img", "hosted-photo");
  img.src = item.image;
  img.alt = item.title;
  img.decoding = "async";
  return img;
}
function transfer(source, target) {
  if (!source || !target || !source.animate || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const a = source.getBoundingClientRect(),
    b = target.getBoundingClientRect();
  if (!a.width || !b.width) return;
  const ghost = source.cloneNode();
  const parent = target.closest("dialog") || document.body;
  Object.assign(ghost.style, {
    position: "fixed",
    left: a.left + "px",
    top: a.top + "px",
    width: a.width + "px",
    height: a.height + "px",
    pointerEvents: "none",
    zIndex: "3",
    transformOrigin: "top left",
    borderRadius: "8px",
    objectFit: "contain",
  });
  ghost.setAttribute("aria-hidden", "true");
  parent.append(ghost);
  const animation = ghost.animate(
    [
      { transform: "none", opacity: 0.95 },
      {
        transform: `translate(${b.left - a.left}px,${b.top - a.top}px) scale(${b.width / a.width},${b.height / a.height})`,
        opacity: 0.4,
      },
    ],
    { duration: 520, easing: "cubic-bezier(.25,.8,.3,1)" },
  );
  animation.finished.catch(() => {}).finally(() => ghost.remove());
}

export function bindHostedJourney(root) {
  let run;
  const pages = new Map(),
    work = new Map(),
    thumbnails = new Map();
  const pipeline = element("div", "hosted-journey"),
    generated = element("div", "hosted-work-grid");
  const heading = element("h4", "hosted-section-heading", "商品富图");
  function tick(state) {
    for (const row of state?.products || []) {
      const view = work.get(row.id);
      if (!view) continue;
      const active = row.state === "生成中" && state.status === "running";
      const { done = 0, total = 0, updatedAt = row.startedAt } = row.generation || {};
      const bounded = Math.min(0.94, 1 - Math.exp(-Math.max(0, Date.now() - updatedAt) / 50000));
      const ratio = total ? (done + bounded) / total : bounded * 0.3;
      view.bar.hidden = !active && !row.folder;
      view.bar.value = active ? Math.min(98, 100 * ratio) : row.folder ? 100 : 0;
      const detail = active ? (total ? `已完成 ${done}/${total} 项` : "正在分析原图、准备套图") : row.state;
      if (view.status.textContent !== detail) view.status.textContent = detail || "";
      const tasks = row.generation?.tasks || [];
      const signature = tasks.map((t) => t.status).join("/");
      if (view.signature !== signature) {
        view.signature = signature;
        const names = { queued: "排队", working: "生成中", done: "完成", failed: "失败" };
        view.tasks.replaceChildren(
          ...tasks.map((task) => {
            const label = element("li", "hosted-job-" + task.status);
            label.append(element("span", "", task.label), element("small", "", names[task.status]));
            return label;
          }),
        );
      }
    }
  }
  function render(state) {
    if (state?.id !== run) {
      run = state?.id;
      pages.clear();
      work.clear();
      thumbnails.clear();
      generated.replaceChildren();
      pipeline.replaceChildren();
      root.replaceChildren(pipeline, heading, generated);
    }
    for (const page of state?.pages || []) {
      if (!page.candidates?.length) continue;
      const key = JSON.stringify([page.keyword, page.page]);
      let view = pages.get(key);
      if (!view) {
        const strip = element("div", "hosted-candidates"),
          title = element("h4", "hosted-section-heading");
        pipeline.append(title, strip);
        view = { title, strip, cards: new Map() };
        pages.set(key, view);
        for (const item of page.candidates) {
          const card = element("div", "hosted-candidate"),
            img = photo(item),
            name = element("span", "hosted-short-title", item.title);
          name.title = item.title;
          const selected = element("span", "hosted-choice");
          selected.hidden = true;
          card.append(img, name, selected);
          if (item.weekSold != null) card.append(element("small", "", "周销 " + item.weekSold));
          strip.append(card);
          view.cards.set(item.id, { card, selected });
          thumbnails.set(item.id, img);
        }
      }
      view.title.textContent = `${page.keyword} · 第 ${page.page} 页 · ${page.count} 件候选`;
      const picks = page.picks || [];
      const signature = JSON.stringify(picks.map(p => p.id));
      if (picks.length && view.pickSignature !== signature) {
        view.pickSignature = signature;
        // Keep every selected original visible even when ranking picks from the end of a long page.
        view.strip.prepend(...picks.map(p => view.cards.get(p.id)?.card).filter(Boolean));
        view.strip.scrollLeft = 0;
      }
      for (const picked of picks) {
        const item = view.cards.get(picked.id);
        if (!item) continue;
        item.card.classList.add("is-selected");
        item.selected.textContent = picked.by === "AI" ? "AI 选中" : "本轮选中";
        item.selected.hidden = false;
      }
    }
    for (const row of state?.products || []) {
      if (!row.image || work.has(row.id)) continue;
      const card = element("article", "hosted-work-card"),
        img = photo(row);
      const name = element("span", "hosted-short-title", row.title);
      name.title = row.title;
      const bar = element("progress", ""),
        status = element("small", "");
      bar.max = 100;
      bar.setAttribute("aria-label", row.title + " 富图预计进度");
      const tasks = element("ul", "hosted-job-list");
      card.append(img, name, bar, status, tasks);
      generated.append(card);
      work.set(row.id, { bar, status, tasks });
      if (state.status === "running" && row.state === "生成中")
        requestAnimationFrame(() => {
          if (img.isConnected && root.closest("dialog")?.open) transfer(thumbnails.get(row.id), img);
        });
    }
    root.hidden = !pages.size && !work.size;
    heading.hidden = !work.size;
    tick(state);
  }
  return { render, tick };
}
