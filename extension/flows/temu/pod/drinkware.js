export const mugViews = Object.freeze({ front: "正面图", back: "背面图", seam: "杯口与杯内", fabric: "釉面与杯柄细节" });

export function isMug(product, name = "") {
  if (product?.productFamily) return product.productFamily === "mug";
  if (String(product?.temu?.categoryId) === "10585") return true;
  return /马克杯|咖啡杯|\b(?:mugs?|coffee cups?)\b/iu.test([name, product?.title, product?.sourceCategory].join(" "));
}

export const mugDesignBrief = "你为马克杯设计同系列电商商品图。观察杯身轮廓、杯把、杯口、釉面、内外配色、纹样位置和覆盖范围。garment 字段在此存储杯子结构描述。repeating=周身重复，localized=局部图案，panelled=分区配色，solid=单色素面，uncertain=证据不足。每款仅在原有设计语言、原有纹样家族及用户设置范围内改变杯身配色或印花，保留形状和把手。未知背面只按可见覆盖范围推定，不编造文字、容量、洗护标志、材质或性能。参考图仅为设计素材。";

export function mugPrompt(slot, source, analysis, variant, { useCover } = {}) {
  const view = {
    front: "展示完整杯身的正面与手柄。",
    back: "将同一只杯子绕竖轴旋转半圈，展示杯身背面，把手换到对应一侧。环绕印花自然延续；仅在正面有依据的单幅印花保留在原位置。",
    seam: "从上侧近距离展示同一杯子的杯口、内壁及釉色，保持杯口厚度。",
    fabric: "展示同一杯子可见釉面与杯柄连接点的近景，保留纹样比例及背景光线。",
  };
  return [
    useCover ? "图1提供构图和视角，图2提供本款杯子的设计、颜色和印花。"
      : `参考图为${mugViews[source]}。生成同一只马克杯的${mugViews[slot]}。`,
    view[slot], `杯型与材质外观：${analysis.garment}。可见纹样：${analysis.motifs}。分布：${analysis.layout}。依据：${analysis.evidence}。`,
    `保留杯型、手柄数量、杯柄弧度、杯底、杯口和釉面结构。配色：${variant?.palette || analysis.palette}。`,
    variant?.print ? `按该方案调整印花：${variant.print}。` : "保留同款印花元素与覆盖范围。",
    "输出一张真实商品照片。杯子不添加新配件、文字或标签。",
  ].join("\n");
}


export async function squareMugPhoto(photo) {
  const bmp = await createImageBitmap(photo);
  try {
    const size = 1440;
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    const scale = Math.min(size / bmp.width, size / bmp.height);
    const w = bmp.width * scale, h = bmp.height * scale;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(bmp, (size - w) / 2, (size - h) / 2, w, h);
    return await canvas.convertToBlob({ type: "image/jpeg", quality: .9 });
  } finally { bmp.close(); }
}

export async function mugDimensionsPhoto(dimensions) {
  const cm = [dimensions?.diameterCm, dimensions?.widthWithHandleCm, dimensions?.heightCm].map(Number);
  if (cm.some(value => !Number.isFinite(value) || value <= 0) || cm[1] <= cm[0]) return null;
  const [diameter, width, height] = cm;
  const canvas = new OffscreenCanvas(1200,1200);
  const ctx = canvas.getContext("2d"), scale = 610 / Math.max(width, height);
  const left = (1200 - width * scale) / 2, right = left + diameter * scale;
  const far = left + width * scale, top = 600 - height * scale / 2, bottom = top + height * scale;
  const pen = (color, thickness) => { ctx.strokeStyle = color; ctx.lineWidth = thickness; };
  function line(x1,y1,x2,y2) {
    ctx.beginPath();ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);ctx.stroke();
  }
  function measure(x1,y1,x2,y2,label) {
    pen("#586369", 2);
    line(x1,y1,x2,y2);
    const vertical = x1 === x2;
    for (const [x,y] of [[x1,y1],[x2,y2]]) {
      if (vertical) line(x-10,y,x+10,y); else line(x,y-10,x,y+10);
    }
    ctx.save();ctx.translate((x1+x2)/2, (y1+y2)/2);
    if (vertical) ctx.rotate(-Math.PI/2);
    ctx.textAlign="center";ctx.font="32px sans-serif";ctx.fillStyle="#253038";ctx.fillText(label,0,-13);ctx.restore();
  }
  ctx.fillStyle="white";ctx.fillRect(0,0,1200,1200);
  ctx.fillStyle="#26343d";ctx.font="48px sans-serif";ctx.fillText("Mug dimensions",78,115);
  ctx.font="24px sans-serif";ctx.fillStyle="#64717a";ctx.fillText("Schematic view  /  centimetres",80,159);
  pen("#43515a",7);ctx.lineJoin="round";
  ctx.beginPath();ctx.moveTo(right,top+70);
  ctx.bezierCurveTo(far,top+20,far+3,top+85,far,(top+bottom)/2);
  ctx.bezierCurveTo(far,(top+bottom)/2+70,right+12,bottom-43,right-8,bottom-42);ctx.stroke();
  ctx.beginPath();ctx.moveTo(left,top);ctx.lineTo(left+17,bottom-22);
  ctx.quadraticCurveTo(left+18,bottom,left+42,bottom);ctx.lineTo(right-47,bottom);
  ctx.quadraticCurveTo(right-20,bottom,right-17,bottom-28);ctx.lineTo(right,top);ctx.stroke();
  ctx.beginPath();ctx.ellipse((left+right)/2,top,(right-left)/2,15,0,0,2*Math.PI);ctx.stroke();
  measure(left,top-58,right,top-58,`Ø ${diameter} cm`);
  measure(left-58,top,left-58,bottom,`${height} cm`);
  measure(left,bottom+66,far,bottom+66,`${width} cm`);
  return canvas.convertToBlob({type:"image/jpeg",quality:.92});
}
