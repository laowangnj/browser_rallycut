// YOLOv8n-pose 输出后处理：逐行对应 rallycut/pose.py 的 people()。
// 输出张量形状 [1, 56, 8400]（x, y, w, h, conf, 17×(x, y, conf)），行主序。

export const NUM_ANCHORS = 8400;
export const ROW_SIZE = 56;
export const CONF_THRESHOLD = 0.28;
export const OVERLAP_RATIO = 0.32;

/**
 * @param {Float32Array} data 长度 56*8400 的输出张量
 * @param {number} anchors
 * @returns {Float32Array[]} 每个元素 56 维人员行（置信度降序）
 */
export function people(data, anchors = NUM_ANCHORS) {
  const cands = [];
  const confBase = 4 * anchors;
  for (let j = 0; j < anchors; j++) {
    const conf = data[confBase + j];
    if (!(conf > CONF_THRESHOLD)) continue;
    const row = new Float32Array(ROW_SIZE);
    for (let c = 0; c < ROW_SIZE; c++) row[c] = data[c * anchors + j];
    cands.push(row);
  }
  cands.sort((a, b) => b[4] - a[4]);
  const keep = [];
  for (const row of cands) {
    const x = row[0], y = row[1], w = row[2], h = row[3];
    let suppressed = false;
    for (const other of keep) {
      const X = other[0], Y = other[1], W = other[2], H = other[3];
      const ow = Math.max(0, Math.min(w, W, (w + W) / 2 - Math.abs(x - X)));
      const oh = Math.max(0, Math.min(h, H, (h + H) / 2 - Math.abs(y - Y)));
      if (ow * oh > OVERLAP_RATIO * (w * h + W * H)) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) keep.push(row);
  }
  return keep;
}
