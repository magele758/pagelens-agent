import {planTemuDeclaration} from "./declaration.js";
import {readLocalWorkbook} from "./xlsx.js";
import {loadPricingState,indexWorkbook,saveBook,savePricingOptions,bindStyle} from "./store.js";
export function bindPricingPanel(root, run) {
  root.innerHTML = `<summary>Temu 核价与活动价</summary>
    <label class="field">腾讯文档链接<input data-p="url" type="url" placeholder="https://docs.qq.com/sheet/…"></label>
    <div class="pod-actions"><button type="button" class="secondary" data-p="online">读取在线表格</button>
    <label class="secondary">导入本地 XLSX<input data-p="local" type="file" accept=".xlsx" style="max-width:100%"></label></div>
    <p class="hint" data-p="book"></p><div class="pod-grid">
    <label class="field">款式<select data-p="style"></select></label><label class="field">站点<select data-p="country"></select></label></div>
    <p class="hint" data-p="quote"></p>
    <div class="pod-grid"><label class="field">原申报价格（元）<input data-p="previous" type="number" min="0.01" step="0.01"></label>
    <label class="field">本轮试算<span data-p="calc" aria-live="polite"></span></label></div>
    <label class="field">关联商品（每行一个货号、SPU 或 SKC）<textarea data-p="ids" rows="2"></textarea></label>
    <button type="button" class="secondary" data-p="bind">关联到此款式</button>
    <div class="pod-grid"><label class="field">核价策略<select><option>每轮降低人民币报价</option><option disabled>调整发货仓库（暂未开放）</option></select></label>
    <label class="field">每次降价（元）<input data-p="step" type="number" min="0.01" step="0.01" value="1"></label></div>
    <label class="field">提交方式<select data-p="mode"><option value="demo">填写后由我核对</option><option value="live">核对通过后自动提交</option></select></label>
    <label><input data-p="enabled" type="checkbox"> 全托管执行核价</label>
    <div class="pod-actions"><button type="button" class="secondary" data-p="save">保存策略</button><button type="button" class="primary" data-p="preview">执行 Temu 核价</button></div>
    <p class="hint" data-p="result" role="status"></p>`;
  const q = id=>root.querySelector('[data-p="'+id+'"]');
  let state;
  const options = (sel,items) => sel.replaceChildren(...items.map(s=>new Option(s,s)));
  const selected = () => state?.book?.quotes.find(v=>v.style===q("style").value && v.country===q("country").value);
  function calculate() {
    const quote = selected();
    if (!quote || !q("previous").value) {q("calc").textContent="—";return;}
    const plan = planTemuDeclaration({country:quote.country,currency:"CNY",previous:q("previous").value}, quote, q("step").value);
    q("calc").textContent = plan.status==="eligible" ? "¥"+plan.amount.toFixed(2) : plan.reason;
  }
  q("previous").oninput=calculate;q("step").oninput=calculate;
  function showQuote() {
    const quote = selected();
    q("previous").value="";calculate();
    q("quote").textContent = quote ? `发品价 ¥${quote.listing}　申报价 ¥${quote.floor}　流量加速价 ${quote.traffic ? "¥"+quote.traffic : "—"}　起量流量加速价 ${quote.startupTraffic ? "¥"+quote.startupTraffic : "—"}` : "";
  }
  function countries() {
    options(q("country"), [...new Set((state?.book?.quotes||[]).filter(v=>v.style===q("style").value).map(v=>v.country))]); showQuote();
  }
  async function refresh() {
    state = await loadPricingState();
    const b=state.book, style=q("style").value;
    q("book").textContent=b ? `${b.inventory.length} 张工作表 · ${b.quotes.length} 条站点报价 · ${b.source}` : "尚未导入核价工作簿";
    if (!q("url").value && /^https:/.test(b?.source || "")) q("url").value=b.source;
    options(q("style"), [...new Set((b?.quotes||[]).map(v=>v.style))]);
    if ([...q("style").options].some(o=>o.value===style)) q("style").value=style;
    q("step").value=state.options.decrement; q("enabled").checked=state.options.enabled;
    q("mode").value=state.options.executionMode; countries();
  }
  const act=(id,event,fn)=>q(id).addEventListener(event,async()=>{
    const control=q(id);control.disabled=true;q("result").textContent="正在处理…";
    try {q("result").textContent=await fn() || "已完成。";}
    catch(e){q("result").textContent=e.message;} finally{control.disabled=false;}
  });
  q("style").onchange=countries;q("country").onchange=showQuote;
  const install=async(raw,source)=>{const b=indexWorkbook(raw,source);await saveBook(b);await refresh();return "已读取 "+b.quotes.length+" 条站点报价。";};
  act("local","change",async()=>{const file=q("local").files[0];if(!file)return "";return install(await readLocalWorkbook(await file.arrayBuffer()),file.name);});
  act("online","click",async()=>{const access={origins:["https://docs.qq.com/*"]};if(!await chrome.permissions.contains(access) && !await chrome.permissions.request(access))throw Error("读取在线表需要访问腾讯文档。");const {readOnlineWorkbook}=await import("./online.js");const url=q("url").value.trim();const result=await readOnlineWorkbook(url);return install(result.bytes ? await readLocalWorkbook(result.bytes) : result,url);});
  act("bind","click",async()=>{await bindStyle(q("ids").value.split(/[\n,，]+/u),q("style").value,q("country").value);return "已保存商品与款式的关联。";});
  const save=()=>savePricingOptions({enabled:q("enabled").checked,decrement:q("step").valueAsNumber,executionMode:q("mode").value});
  act("save","click",async()=>{await save();return "核价策略已保存。";});
  act("preview","click",async()=>{
    await save();
    const r=await run();
    return r?.reason || `已读取 ${r?.total ?? 0} 行 · 已填写报价 ${r?.filled ?? 0} 行 · 已选放弃调整 ${r?.abandoned ?? 0} 行 · 待核对 ${r?.skipped ?? 0} 行。${r?.submitted ? "Temu 已确认提交。" : r?.drawerOpen ? "核价表单待提交。" : ""}`;
  });
  root.addEventListener("toggle",()=>{if(root.open)refresh().catch(e=>{q("result").textContent=e.message;});});
}
