import { mean, round6, skewness, variance } from './math.js';

export function replicaNaiveStats(samples) {
  const byStratum = new Map();
  const perReplica = [];
  for (const report of samples) {
    const values = (report.rows ?? []).map((row) => row.value);
    const stats = {
      replicaId: report.replicaId,
      stratumId: report.stratumId,
      method: report.method,
      sampleCount: values.length,
      mean: round6(mean(values)),
      variance: round6(variance(values)),
      skewness: round6(skewness(values)),
      ci: null,
    };
    if (Number.isFinite(stats.variance) && values.length >= 2) {
      const se = Math.sqrt(stats.variance / values.length);
      const margin = 1.96 * se;
      stats.ci = {
        lower: round6(stats.mean - margin),
        upper: round6(stats.mean + margin),
        level: 0.95,
        se: round6(se),
      };
    }
    perReplica.push(stats);
    if (!byStratum.has(report.stratumId)) byStratum.set(report.stratumId, []);
    byStratum.get(report.stratumId).push(stats);
  }
  return { perReplica, byStratum };
}

function methodMixing(view) {
  const methods = view.design.methods;
  const mixed = methods.length > 1;
  return {
    stratumId: view.stratumId,
    mixed,
    methods,
    message: mixed
      ? `Stratum ${view.stratumId} mixes ${methods.join(' + ')} sampling; count-based merge rejected, inclusion-probability weighting applied`
      : null,
  };
}

function countConflicts(view) {
  const counts = view.groups.map((group) => ({
    groupId: group.id,
    method: group.method,
    seed: group.seed,
    sampleCount: group.sampleCount,
  }));
  const distinctCounts = [...new Set(counts.map((entry) => entry.sampleCount))];
  return {
    stratumId: view.stratumId,
    conflict: distinctCounts.length > 1,
    counts,
    spread: counts.length ? Math.max(...counts.map((entry) => entry.sampleCount)) -
      Math.min(...counts.map((entry) => entry.sampleCount)) : 0,
  };
}

export function detectConflicts({
  samples,
  dedupViews,
  stratumResults,
  naive,
  tolerance = {},
}) {
  const duplicateTolerance = tolerance.duplicateRate ?? 0.05;
  const histogramTolerance = tolerance.histogram ?? 0.1;
  const skewTolerance = tolerance.skew ?? 0.5;
  const conflicts = [];
  const methodMixingByStratum = [];
  const countByStratum = [];

  for (const view of dedupViews.values()) {
    const mixing = methodMixing(view);
    methodMixingByStratum.push(mixing);
    if (mixing.mixed) {
      conflicts.push({ type: 'METHOD_MIXING', severity: 'warning', ...mixing });
    }

    const counts = countConflicts(view);
    countByStratum.push(counts);
    if (counts.conflict) {
      conflicts.push({
        type: 'SAMPLE_COUNT_MISMATCH',
        severity: 'warning',
        stratumId: view.stratumId,
        message: `Capture groups reported differing sample counts (spread=${counts.spread})`,
        counts: counts.counts,
      });
    }

    const duplicateRate = view.totalSeen > 0 ? view.duplicateCount / view.totalSeen : 0;
    if (view.duplicateCount > 0) {
      conflicts.push({
        type: 'DUPLICATE_ROWS',
        severity: duplicateRate > duplicateTolerance ? 'error' : 'warning',
        stratumId: view.stratumId,
        duplicateCount: view.duplicateCount,
        rawSeen: view.totalSeen,
        unique: view.rows.length,
        duplicateRate: round6(duplicateRate),
        tolerance: duplicateTolerance,
        message: `${view.duplicateCount} repeated row observations removed (${round6(duplicateRate * 100)}% of seen rows)`,
      });
    }

    const crossMethodRows = view.rows.filter((row) => {
      const methods = [...row.groupIds].map((groupId) =>
        view.groups.find((group) => group.id === groupId)?.method);
      return new Set(methods).size > 1;
    });
    if (crossMethodRows.length > 0) {
      conflicts.push({
        type: 'CROSS_METHOD_OVERLAP',
        severity: 'info',
        stratumId: view.stratumId,
        rowCount: crossMethodRows.length,
        keys: crossMethodRows.slice(0, 20).map((row) => row.key),
        message: `${crossMethodRows.length} rows were captured by more than one sampling method; union inclusion probability applied`,
      });
    }
  }

  for (const result of stratumResults) {
    if (result.histogram.maxBinDiff > histogramTolerance) {
      conflicts.push({
        type: 'HISTOGRAM_DRIFT',
        severity: 'error',
        stratumId: result.stratumId,
        maxBinDiff: result.histogram.maxBinDiff,
        tolerance: histogramTolerance,
        message: `Replica histogram proportion drift ${result.histogram.maxBinDiff} exceeds tolerance ${histogramTolerance}`,
      });
    }
    if (
      Number.isFinite(result.pageSkew.pageMeanSkewness) &&
      Math.abs(result.pageSkew.pageMeanSkewness) > skewTolerance
    ) {
      conflicts.push({
        type: 'PAGE_SKEW',
        severity: 'warning',
        stratumId: result.stratumId,
        pageMeanSkewness: result.pageSkew.pageMeanSkewness,
        hottestPage: result.pageSkew.hottestPage,
        hotPageShare: result.pageSkew.hotPageShare,
        tolerance: skewTolerance,
        message: `Page-level mean skewness ${result.pageSkew.pageMeanSkewness} exceeds tolerance ${skewTolerance}`,
      });
    }
    if (result.skewBias && result.skewBias.absBias > skewTolerance) {
      conflicts.push({
        type: 'SKEW_ESTIMATE_BIAS',
        severity: 'error',
        stratumId: result.stratumId,
        ...result.skewBias,
        message: 'Count-based (naive) skewness drifts from the inclusion-weighted estimate',
      });
    }
  }

  const naiveByStratum = naive.byStratum;
  for (const [stratumId, statsList] of naiveByStratum) {
    for (let index = 0; index < statsList.length; index += 1) {
      for (let other = index + 1; other < statsList.length; other += 1) {
        const left = statsList[index];
        const right = statsList[other];
        if (left.ci && right.ci && (left.ci.upper < right.ci.lower || right.ci.upper < left.ci.lower)) {
          conflicts.push({
            type: 'REPLICA_CI_DISJOINT',
            severity: 'error',
            stratumId,
            replicas: [left.replicaId, right.replicaId],
            methods: [left.method, right.method],
            leftCi: left.ci,
            rightCi: right.ci,
            message: `Replica 95% CIs do not overlap between ${left.replicaId} and ${right.replicaId}`,
          });
        }
      }
    }
  }

  const severityRank = { info: 0, warning: 1, error: 2 };
  conflicts.sort((left, right) => severityRank[right.severity] - severityRank[left.severity]);

  return {
    summary: {
      total: conflicts.length,
      errors: conflicts.filter((entry) => entry.severity === 'error').length,
      warnings: conflicts.filter((entry) => entry.severity === 'warning').length,
      info: conflicts.filter((entry) => entry.severity === 'info').length,
      mixedMethodStrata: methodMixingByStratum.filter((entry) => entry.mixed).map((entry) => entry.stratumId),
    },
    methodMixing: methodMixingByStratum,
    sampleCounts: countByStratum,
    conflicts,
  };
}
