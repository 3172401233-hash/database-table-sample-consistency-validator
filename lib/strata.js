import {
  confidenceInterval,
  round6,
  skewness,
  weightedMean,
  weightedMoments,
} from './math.js';

function defaultEdges(values, binCount) {
  if (values.length === 0) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) return [min, max + 1];
  const width = (max - min) / binCount;
  return Array.from({ length: binCount + 1 }, (_, index) => min + index * width);
}

function resolveEdges(rows, config) {
  if (config?.binEdges && config.binEdges.length >= 2) return [...config.binEdges].sort((a, b) => a - b);
  const binCount = config?.binCount ?? 10;
  return defaultEdges(rows.map((row) => row.value), binCount);
}

function binIndex(value, edges) {
  if (value < edges[0]) return -1;
  for (let index = 0; index < edges.length - 1; index += 1) {
    const isLast = index === edges.length - 2;
    if (value >= edges[index] && (value < edges[index + 1] || (isLast && value <= edges[index + 1]))) {
      return index;
    }
  }
  return edges.length - 2;
}

function buildHistogram(rows, edges, effectiveN, fpc, confidence) {
  const bins = edges.slice(0, -1).map((start, index) => ({
    binStart: round6(start),
    binEnd: round6(edges[index + 1]),
    weightedCount: 0,
    proportion: 0,
    se: NaN,
    ci: { lower: NaN, upper: NaN },
  }));
  let totalWeight = 0;
  for (const row of rows) {
    const index = binIndex(row.value, edges);
    if (index < 0) continue;
    bins[index].weightedCount += row.weight;
    totalWeight += row.weight;
  }
  for (const bin of bins) {
    if (totalWeight <= 0) continue;
    const proportion = bin.weightedCount / totalWeight;
    bin.proportion = round6(proportion);
    const se = Math.sqrt(Math.max(0, proportion * (1 - proportion) * fpc) / Math.max(1, effectiveN));
    bin.se = round6(se);
    const zMargin = 1.96 * se;
    bin.ci = {
      lower: round6(Math.max(0, proportion - zMargin)),
      upper: round6(Math.min(1, proportion + zMargin)),
      level: confidence,
    };
  }
  return { binEdges: edges.map(round6), bins, totalWeight: round6(totalWeight) };
}

function compareReplicaHistograms(reports, edges) {
  const conflicts = [];
  for (const report of reports) {
    if (!Array.isArray(report.histogram) || report.histogram.length === 0) continue;
    const total = report.histogram.reduce((sum, bin) => sum + bin.count, 0);
    for (const bin of report.histogram) {
      const midpoint = (bin.binStart + bin.binEnd) / 2;
      const index = binIndex(midpoint, edges);
      if (index < 0 || total <= 0) continue;
      conflicts.push({
        replicaId: report.replicaId,
        stratumId: report.stratumId,
        method: report.method,
        binStart: bin.binStart,
        binEnd: bin.binEnd,
        replicaProportion: round6(bin.count / total),
        mappedBinIndex: index,
      });
    }
  }
  return conflicts;
}

function analyzePages(rows, stratum) {
  const paged = rows.filter((row) => row.pageId !== null && row.pageId !== undefined);
  if (paged.length === 0) {
    return {
      observedPages: 0,
      estimatedTotalPages: null,
      pageCoverage: null,
      pageMeanSkewness: NaN,
      hotPageShare: NaN,
      hottestPage: null,
      pageMeans: [],
    };
  }
  const pages = new Map();
  for (const row of paged) {
    if (!pages.has(row.pageId)) pages.set(row.pageId, { pageId: row.pageId, weight: 0, mass: 0, rows: 0 });
    const page = pages.get(row.pageId);
    page.weight += row.weight;
    page.mass += row.weight * row.value;
    page.rows += 1;
  }
  const pageList = [...pages.values()].map((page) => ({
    ...page,
    mean: page.mass / page.weight,
  }));
  const totalWeight = pageList.reduce((sum, page) => sum + page.weight, 0);
  const means = pageList.map((page) => page.mean);
  const pageWeights = pageList.map((page) => page.weight);
  const hottest = pageList.reduce((best, page) => (page.weight > best.weight ? page : best), pageList[0]);
  const estimatedTotalPages = stratum.pageSize
    ? Math.max(pages.size, Math.ceil(stratum.size / stratum.pageSize))
    : null;
  return {
    observedPages: pages.size,
    estimatedTotalPages,
    pageCoverage: estimatedTotalPages ? round6(pages.size / estimatedTotalPages) : null,
    pageMeanSkewness: round6(skewness(means)),
    hotPageShare: round6(hottest.weight / totalWeight),
    hottestPage: hottest.pageId,
    pageMeans: pageList
      .sort((left, right) => right.weight - left.weight)
      .map((page) => ({
        pageId: page.pageId,
        mean: round6(page.mean),
        estimatedRows: round6(page.weight),
        sampledRows: page.rows,
      })),
  };
}

export function analyzeStratum(view, stratum, options) {
  const { confidence = 0.95, histogram: histogramConfig, tolerance = {} } = options;
  const rows = view.rows;
  const values = rows.map((row) => row.value);
  const weights = rows.map((row) => row.weight);
  const uniqueN = rows.length;
  const design = view.design;
  const nEff = Math.min(design.effectiveN, stratum.size);
  const fpc = Math.max(0, 1 - nEff / stratum.size);

  const moments = weightedMoments(values, weights);
  if (rows.length === 0) {
    return {
      stratumId: stratum.stratumId,
      stratumSize: stratum.size,
      weight: round6(stratum.size / options.totalSize),
      methods: [],
      replicas: view.replicaCount,
      captureGroups: [],
      samples: {
        rawSeen: 0,
        unique: 0,
        duplicates: 0,
        effectiveN: 0,
        kishEffectiveN: NaN,
        deff: 1,
        icc: 0,
        avgClusterSize: 1,
        inclusionProbability: { min: 0, max: 0 },
      },
      estimate: {
        total: NaN,
        htTotal: NaN,
        mean: NaN,
        variance: NaN,
        sd: NaN,
        skewness: NaN,
        se: NaN,
        df: 0,
        fpc: NaN,
        ciMean: { lower: NaN, upper: NaN, level: confidence, se: NaN },
        totalSE: NaN,
        ciTotal: { lower: NaN, upper: NaN, level: confidence, se: NaN },
      },
      pageSkew: analyzePages([], stratum),
      histogram: {
        binEdges: (histogramConfig?.binEdges ?? []).map(round6),
        bins: [],
        totalWeight: 0,
        maxBinDiff: 0,
        tolerance: tolerance.histogram ?? 0.1,
        replicaDiffs: [],
      },
      skewBias: null,
      duplicateRows: [],
      warning: 'Stratum has no sampled rows; statistics are not estimable and a full resample is required',
    };
  }
  const sumWeights = weights.reduce((sum, weight) => sum + weight, 0);
  const htTotal = values.reduce((sum, value, index) => sum + value * weights[index], 0);
  const meanEstimate = Number.isFinite(moments.mean)
    ? moments.mean
    : htTotal / Math.max(1, sumWeights);
  const totalEstimate = meanEstimate * stratum.size;
  const seMean = moments.variance > 0
    ? Math.sqrt((moments.variance * fpc) / Math.max(1, nEff))
    : 0;
  const df = Math.max(1, Math.floor(Math.min(nEff, uniqueN)) - 1);
  const ciMean = confidenceInterval(meanEstimate, seMean, df, confidence);
  const seTotal = seMean * stratum.size;
  const ciTotal = confidenceInterval(totalEstimate, seTotal, df, confidence);

  const edges = resolveEdges(rows, histogramConfig);
  const histogram = buildHistogram(rows, edges, nEff, fpc, confidence);
  const replicaBins = compareReplicaHistograms(options.reportsForStratum ?? [], edges);
  const histogramDiffs = replicaBins.map((entry) => ({
    ...entry,
    mergedProportion: histogram.bins[entry.mappedBinIndex]?.proportion ?? 0,
    absDiff: round6(Math.abs(entry.replicaProportion - (histogram.bins[entry.mappedBinIndex]?.proportion ?? 0))),
  }));
  const maxHistogramDiff = histogramDiffs.reduce((best, entry) => Math.max(best, entry.absDiff), 0);

  const pageSkew = analyzePages(rows, stratum);
  const naive = options.naiveByStratum?.get(stratum.stratumId);
  const skewBias = naive && Number.isFinite(naive.skewness) && Number.isFinite(moments.skewness)
    ? {
      naiveSkewness: round6(naive.skewness),
      weightedSkewness: round6(moments.skewness),
      absBias: round6(naive.skewness - moments.skewness),
      relativeBiasPct: moments.skewness !== 0
        ? round6(((naive.skewness - moments.skewness) / Math.abs(moments.skewness)) * 100)
        : null,
    }
    : null;

  return {
    stratumId: stratum.stratumId,
    stratumSize: stratum.size,
    weight: round6(stratum.size / options.totalSize),
    methods: design.methods,
    replicas: view.replicaCount,
    captureGroups: view.groups.map((group) => ({
      id: group.id,
      method: group.method,
      seed: group.seed,
      blockSize: group.blockSize,
      sampleCount: group.sampleCount,
      inclusionProbability: round6(group.pi),
      replicas: group.replicas,
    })),
    samples: {
      rawSeen: view.totalSeen,
      unique: uniqueN,
      duplicates: view.duplicateCount,
      effectiveN: round6(nEff),
      kishEffectiveN: round6(design.kishEffectiveN),
      deff: round6(design.deff),
      icc: round6(design.icc),
      avgClusterSize: round6(design.avgClusterSize),
      inclusionProbability: {
        min: round6(rows.length ? Math.min(...rows.map((row) => row.inclusionProbability)) : 0),
        max: round6(Math.max(...rows.map((row) => row.inclusionProbability))),
      },
    },
    estimate: {
      total: round6(totalEstimate),
      htTotal: round6(htTotal),
      mean: round6(meanEstimate),
      variance: round6(moments.variance),
      sd: round6(Math.sqrt(moments.variance || 0)),
      skewness: round6(moments.skewness),
      se: ciMean.se,
      df,
      fpc: round6(fpc),
      ciMean,
      totalSE: round6(seTotal),
      ciTotal,
    },
    pageSkew,
    histogram: {
      ...histogram,
      maxBinDiff: round6(maxHistogramDiff),
      tolerance: tolerance.histogram ?? 0.1,
      replicaDiffs: histogramDiffs,
    },
    skewBias,
    duplicateRows: view.duplicateRows,
  };
}

export function combineStrata(stratumResults, totalSize, confidence = 0.95) {
  const estimable = stratumResults.filter((result) => Number.isFinite(result.estimate.mean));
  const coveredSize = estimable.reduce((sum, result) => sum + result.stratumSize, 0);
  const weightedTotal = estimable.reduce((sum, result) => sum + result.estimate.total, 0);
  const combinedMean = coveredSize > 0 ? weightedTotal / coveredSize : NaN;
  const totalVariance = estimable.reduce((sum, result) => {
    const weight = result.stratumSize / totalSize;
    return sum + (weight ** 2) * (result.estimate.se ** 2);
  }, 0);
  const totalSE = Math.sqrt(totalVariance);
  const df = estimable.reduce(
    (sum, result) => sum + Math.max(1, result.estimate.df),
    0,
  );
  const ci = confidenceInterval(combinedMean, totalSE, df, confidence);
  const finiteSkew = estimable.filter((result) => Number.isFinite(result.estimate.skewness));
  const combinedSkewness = weightedMean(
    finiteSkew.map((result) => result.estimate.skewness),
    finiteSkew
      .map((result) => result.stratumSize)
  );
  return {
    totalSize,
    coveredSize,
    uncoveredStrata: stratumResults
      .filter((result) => !Number.isFinite(result.estimate.mean))
      .map((result) => result.stratumId),
    totalEstimate: round6(weightedTotal),
    mean: round6(combinedMean),
    se: ci.se,
    df,
    ciMean: ci,
    ciTotal: confidenceInterval(weightedTotal, totalSE * totalSize, df, confidence),
    skewness: round6(combinedSkewness),
  };
}
