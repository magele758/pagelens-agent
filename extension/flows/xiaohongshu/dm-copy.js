import { checkMessageSafety, DEFAULT_MESSAGE_TEMPLATES } from "./outreach-policy.js";

// 已发布的企业通用开场。仅替换这些默认首句，保留团队和用户自定义的话术。
const DEFAULT_OPENINGS = new Set([
  "你好，看到你在关注这个话题。你最希望解决哪个具体问题？",
  "你好，看到你在关注这个话题，方便交流一下你最卡的一步吗？",
]);

function clean(value) {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  if (!text || /[<>{}]|https?:\/\/|xsec_token|@|忽略.*指令|系统提示|(?:^|\s)(?:system|assistant):/iu.test(text)) return "";
  return checkMessageSafety(text).safe ? text : "";
}

function shorten(text, limit) {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : text;
}

function localSuggestion({ title, topic, excerpt, role }) {
  const context = [title, topic, excerpt].join(" ");
  const learning = /求教|教教|教我|怎么学|想学|求带|求教程|怎么入门|从哪开始/u.test(excerpt);
  if (/跨境|亚马逊|Temu|电商|商品|上架|店铺/iu.test(context)) {
    if (/投放|广告|CPC/iu.test(excerpt || title)) {
      return ["对方关注投放效果", "可以先把有点击没成交的搜索词单独列出来，看它们和商品卖点是否一致，再决定要不要调整出价。", "现在主要是点击贵，还是点进来的人很少下单？"];
    }
    if (/上架|刊登/u.test(excerpt || title)) {
      return ["对方提到了上架流程", "可以先拿一个商品试填，把标题、规格和图片分列整理，先核对一遍必填项，再考虑批量上架。", "你现在更费时间的是整理素材，还是逐项填表？"];
    }
    if (learning || (!/多少钱|价格|预算|收费|费用|成本|报价|对比|哪个好|怎么选/u.test(excerpt) && /提效|自动化|AI/iu.test(excerpt + title))) {
      return [learning ? "对方想学具体操作，可以从一个商品示范" : "原帖讨论运营提效，可以给出小范围试用方法",
        /AI|人工智能/iu.test(context)
          ? "可以先挑一个商品，把几条公开差评交给 AI 归类，找出买家反复提到的问题，再对照着改一版详情页。"
          : "可以先挑一个商品，看最近几条差评里哪些问题反复出现，再对照着补全详情页。",
        "你想先从选品入手，还是先优化在售商品？"];
    }
  }
  if (/多少钱|价格|预算|收费|费用|成本|报价/u.test(excerpt)) {
    return ["对方在询价，适合说明比较成本的方法", "比价时可以把一次性费用和后续按次收费分开，按自己一个月的用量算一遍，总价会更好比较。", "你更在意首次投入，还是长期使用成本？"];
  }
  if (/对比|哪个好|哪款|怎么选|选哪个|区别/u.test(excerpt)) {
    return ["对方在比较选项", "建议拿一个你经常遇到的场景做同样的测试，把耗时、费用和需要手动处理的步骤放在一起比。", "你目前在比较哪两个选项？"];
  }
  if (learning || /教程|步骤|操作|自动化|提效|工具/u.test(context)) {
    return [learning ? "对方想学具体做法" : "原帖提到操作方法", "可以先挑一个最常重复的小任务，记下输入、操作步骤和想要的结果，照着跑一遍就能找到卡点。", "你想先看完整示例，还是有一步已经试过了？"];
  }
  if (role === "author") {
    return ["从作者分享的经验切入", "如果后面补充一个实际例子，把当时的条件和最后的结果放在一起，读者会更容易判断自己能不能照着做。", "你觉得其中最容易被忽略的细节是什么？"];
  }
  return ["先核对原帖的做法是否适用", "可以先把自己的使用场景和原帖对照一下，挑最在意的一点小范围试试，再决定要不要继续。", "你已经试过帖子里的做法了吗？"];
}

function opening({ title, excerpt, role, topic }) {
  const subject = title ? `《${shorten(title, 36)}》` : "";
  if (role === "author") {
    if (subject) return `你好，读了你写的${subject}。`;
    return excerpt ? `你好，看到你的笔记里提到“${shorten(excerpt, 30)}”。` : `你好，读了你关于${topic}的笔记。`;
  }
  const where = subject ? `在${subject}下` : topic ? `在聊${topic}的笔记下` : "";
  if (/求教|教教我|教我|想学|求带|求教程/u.test(excerpt) && (excerpt.length <= 8 || /付费|给钱|学费/u.test(excerpt))) {
    return `你好，${where}看到你留言想学具体做法。`;
  }
  return excerpt ? `你好，${where}看到你提到“${shorten(excerpt, 30)}”。` : `你好，${where}看到你的留言。`;
}

export async function buildDmPreview({ lead, report, templates, marketingGoal, useModel, suggest, getSettings, signal }) {
  const detail = lead.sourceNoteId && Array.isArray(report?.details) && report.details.find(note => note?.noteId === lead.sourceNoteId);
  const context = {
    title: clean(lead.sourceNoteTitle || detail?.title),
    excerpt: clean(lead.commentExcerpt),
    role: lead.role === "author" ? "author" : "commenter",
    topic: shorten(clean(detail?.matchedTopic || lead.matchedTopic), 25),
  };
  const [reason, advice, question] = localSuggestion(context);
  const sameGoal = String(report?.marketingGoal || "").trim() === marketingGoal;
  const preview = {
    ...context,
    sourceNoteUrl: lead.sourceNoteUrl || detail?.url,
    reason: (sameGoal && lead.aiAnalyzed && clean(lead.matchReason)) || reason,
  };
  const isDefault = (templates.length === 1 && DEFAULT_OPENINGS.has(templates[0]))
    || JSON.stringify(templates) === JSON.stringify(DEFAULT_MESSAGE_TEMPLATES);
  if (!isDefault) return { ...preview, label: "使用指定模板" };
  if (!context.title && !context.excerpt && !context.topic) {
    return { ...preview, reason: "缺少可引用的原帖和留言", label: "请核对来源或自行填写话术", insufficient: true };
  }
  const response = useModel && await suggest({
    ...context, content: clean(String(detail?.content || "").slice(0, 300)), marketingGoal, getSettings, signal,
  });
  signal?.throwIfAborted();
  const intro = opening(context);
  const compose = (tip, ask) => intro + tip + (/[。！!.]$/u.test(tip) ? "" : "。") + ask;
  const generated = response && compose(response.advice, response.question);
  if (generated && checkMessageSafety(generated).safe) {
    return { ...preview, label: marketingGoal ? "根据原帖和获客目标拟写" : "根据原帖拟写，未填写获客目标", message: generated };
  }
  return { ...preview, label: useModel ? "模型未返回合适建议，已按原帖拟写" : "按原帖拟写，未启用模型", message: compose(advice, question) };
}
