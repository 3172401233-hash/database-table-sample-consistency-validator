const round6 = (value) =>
  Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : value;

/** Acklam's inverse standard normal CDF (Beasley-Springer-Moro constants). */
export function normalQuantile(p) {
  if (p <= 0 || p >= 1) {
    throw new RangeError(`normalQuantile expects 0 < p < 1, got ${p}`);
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -0.3223964580411365, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 0.3224671290700398, 2.445134137142996,
    3.754408661907416,
  ];
  const plow = 0.02425;
  const phigh = 1 - plow;
  let q;
  let r;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p > phigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return (
      -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  q = p - 0.5;
  r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

/** Student-t quantile via Cornish-Fisher expansion around the normal quantile. */
export function tQuantile(p, df) {
  if (!Number.isFinite(df) || df <= 0) return normalQuantile(p);
  const z = normalQuantile(p);
  const z3 = z ** 3;
  const z5 = z ** 5;
  const g1 = (z3 + z) / 4;
  const g2 = (5 * z5 + 16 * z3 + 3 * z) / 96;
  const g3 = (3 * z5 + 19 * z3 + 17 * z) / 384;
  const g4 = (79 * z5 + 776 * z3 + 1481 * z) / 92160;
  return z + g1 / df + g2 / (df * df) + g3 / (df ** 3) + g4 / (df ** 4);
}

export function mean(values) {
  if (values.length === 0) return NaN;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function variance(values) {
  if (values.length < 2) return NaN;
  const mu = mean(values);
  const sumSq = values.reduce((sum, value) => sum + (value - mu) ** 2, 0);
  return sumSq / (values.length - 1);
}

export function skewness(values) {
  const n = values.length;
  if (n < 3) return NaN;
  const mu = mean(values);
  const m2 = values.reduce((sum, value) => sum + (value - mu) ** 2, 0) / n;
  const m3 = values.reduce((sum, value) => sum + (value - mu) ** 3, 0) / n;
  if (m2 <= 0) return NaN;
  const g1 = m3 / m2 ** 1.5;
  return (g1 * Math.sqrt(n * (n - 1))) / (n - 2);
}

/** Reliability-weight (frequency-weight) mean. */
export function weightedMean(values, weights) {
  const sumW = weights.reduce((sum, weight) => sum + weight, 0);
  if (sumW <= 0) return NaN;
  const sumXw = values.reduce((sum, value, index) => sum + value * weights[index], 0);
  return sumXw / sumW;
}

/**
 * Weighted moments using the direct (frequency-weight) G1 formulation.
 * Variance gets the Kish degrees-of-freedom correction; both remain stable
 * when inclusion probabilities differ strongly across rows.
 */
export function weightedMoments(values, weights) {
  const n = values.length;
  const sumW = weights.reduce((sum, weight) => sum + weight, 0);
  if (n < 2 || sumW <= 0) {
    return { mean: n === 1 ? values[0] : NaN, variance: NaN, skewness: NaN, sumW };
  }
  const mu = weightedMean(values, weights);
  let sumWx2 = 0;
  let sumWx3 = 0;
  for (let index = 0; index < n; index += 1) {
    const delta = values[index] - mu;
    sumWx2 += weights[index] * delta * delta;
    sumWx3 += weights[index] * delta ** 3;
  }
  const sumW2 = weights.reduce((sum, weight) => sum + weight * weight, 0);
  const correction = (sumW - sumW2 / sumW) * (sumW / n);
  const varianceEstimate = correction > 0 ? (sumWx2 / sumW) * (sumW / correction) : NaN;
  let skewnessEstimate = NaN;
  if (n >= 3 && sumWx2 > 0) {
    const g1 = (sumWx3 / sumW) / ((sumWx2 / sumW) ** 1.5);
    const candidate = g1 * (Math.sqrt(n * (n - 1)) / (n - 2));
    skewnessEstimate = Number.isFinite(candidate)
      ? clamp(candidate, -1e6, 1e6)
      : NaN;
  }
  return {
    mean: mu,
    variance: varianceEstimate,
    skewness: skewnessEstimate,
    sumW,
  };
}

export function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/**
 * Intraclass correlation and design effect for clustered (block) sampling,
 * estimated from a one-way ANOVA across pages.
 * ICC = (MS_between - MS_within) / (MS_between + (mBar - 1) * MS_within).
 */
export function clusterDesignEffect(pages) {
  const pageIds = [...new Set(pages.map((row) => row.pageId))].filter(
    (pageId) => pageId !== undefined && pageId !== null,
  );
  const groups = pageIds
    .map((pageId) => pages.filter((row) => row.pageId === pageId).map((row) => row.value))
    .filter((group) => group.length > 0);
  if (groups.length < 2) {
    return { icc: 0, deff: 1, avgClusterSize: groups[0]?.length ?? 1 };
  }
  const totalN = groups.reduce((sum, group) => sum + group.length, 0);
  const grandMean = groups.flat().reduce((sum, value) => sum + value, 0) / totalN;
  const avgClusterSize = totalN / groups.length;
  const pageMeans = groups.map((group) => mean(group));
  const betweenPageVariance = groups.reduce(
    (sum, group, index) => sum + group.length * (pageMeans[index] - grandMean) ** 2,
    0,
  ) / totalN;
  const totalVariance = groups
    .flat()
    .reduce((sum, value) => sum + (value - grandMean) ** 2, 0) / totalN;
  const ratioIcc = totalVariance > 0 ? clamp(betweenPageVariance / totalVariance, 0, 1) : 0;
  const ssBetween = groups.reduce(
    (sum, group) => sum + group.length * (mean(group) - grandMean) ** 2,
    0,
  );
  const ssWithin = groups.reduce(
    (sum, group) => sum + group.reduce((inner, value) => inner + (value - mean(group)) ** 2, 0),
    0,
  );
  const msBetween = ssBetween / (groups.length - 1);
  const msWithin = ssWithin / (totalN - groups.length);
  let icc = 0;
  if (msBetween + (avgClusterSize - 1) * msWithin > 0) {
    icc = (msBetween - msWithin) / (msBetween + (avgClusterSize - 1) * msWithin);
  }
  icc = clamp(icc, 0, 1);
  const stableIcc = Math.max(icc, ratioIcc);
  return {
    icc: stableIcc,
    deff: 1 + (avgClusterSize - 1) * stableIcc,
    avgClusterSize,
  };
}

/** Kish effective sample size for unequal weights, further scaled by design effect. */
export function effectiveSampleSize(weights, deff = 1) {
  const sumW = weights.reduce((sum, weight) => sum + weight, 0);
  const sumW2 = weights.reduce((sum, weight) => sum + weight * weight, 0);
  if (sumW <= 0 || deff <= 0) return NaN;
  return (sumW * sumW) / (sumW2 * deff);
}

export function confidenceInterval(pointEstimate, standardError, df, confidence = 0.95) {
  if (!Number.isFinite(standardError) || standardError <= 0) {
    return {
      lower: pointEstimate,
      upper: pointEstimate,
      level: confidence,
      se: round6(standardError),
    };
  }
  const critical = tQuantile((1 + confidence) / 2, df);
  const margin = critical * standardError;
  return {
    lower: round6(pointEstimate - margin),
    upper: round6(pointEstimate + margin),
    level: confidence,
    se: round6(standardError),
  };
}

export { round6 };
