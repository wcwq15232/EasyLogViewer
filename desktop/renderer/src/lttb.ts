/**
 * Largest-Triangle-Three-Buckets (LTTB) downsampling.
 * Preserves sharp spikes, oscillations, and saturation peaks much better than uniform striding.
 */
export function lttbIndices(
  x: ArrayLike<number>,
  y: ArrayLike<number | null>,
  startIdx: number,
  endIdx: number,
  threshold: number,
): number[] {
  const len = endIdx - startIdx;
  if (len <= 0) return [];
  if (threshold <= 2 || len <= threshold) {
    const out = new Array<number>(len);
    for (let i = 0; i < len; i++) out[i] = startIdx + i;
    return out;
  }

  const sampled: number[] = [];
  sampled.push(startIdx);

  const bucketSize = (len - 2) / (threshold - 2);
  let a = startIdx;

  for (let i = 0; i < threshold - 2; i++) {
    let avgX = 0;
    let avgY = 0;
    let avgCount = 0;

    let avgRangeStart = startIdx + Math.floor((i + 1) * bucketSize) + 1;
    let avgRangeEnd = startIdx + Math.floor((i + 2) * bucketSize) + 1;
    if (avgRangeEnd > endIdx) avgRangeEnd = endIdx;

    for (let j = avgRangeStart; j < avgRangeEnd; j++) {
      const yv = y[j];
      if (yv !== null && Number.isFinite(yv)) {
        avgX += x[j];
        avgY += yv;
        avgCount++;
      }
    }
    if (avgCount > 0) {
      avgX /= avgCount;
      avgY /= avgCount;
    } else {
      avgX = x[avgRangeStart];
      avgY = 0;
    }

    const rangeOffs = startIdx + Math.floor(i * bucketSize) + 1;
    const rangeTo = Math.min(endIdx - 1, startIdx + Math.floor((i + 1) * bucketSize) + 1);

    const pointAX = x[a];
    const ayRaw = y[a];
    const pointAY = ayRaw !== null && Number.isFinite(ayRaw) ? ayRaw : 0;

    let maxArea = -1;
    let nextA = rangeOffs;

    for (let j = rangeOffs; j < rangeTo; j++) {
      const jyRaw = y[j];
      if (jyRaw === null || !Number.isFinite(jyRaw)) continue;
      const area = Math.abs(
        (pointAX - avgX) * (jyRaw - pointAY) - (pointAX - x[j]) * (avgY - pointAY),
      );
      if (area > maxArea) {
        maxArea = area;
        nextA = j;
      }
    }

    sampled.push(nextA);
    a = nextA;
  }

  sampled.push(endIdx - 1);
  return sampled;
}

/** Binary search first index where arr[i] >= target */
export function lowerBound(arr: ArrayLike<number>, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
