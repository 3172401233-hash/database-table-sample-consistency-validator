import { detectConflicts, replicaNaiveStats } from './lib/conflicts.js';
import { dedupeSamples } from './lib/dedup.js';
import { buildResamplePlan, errorEstimates } from './lib/resample.js';
import { analyzeStratum, combineStrata } from './lib/strata.js';
import { mean, round6, skewness, variance } from './lib/math.js';

const METHODS = new Set(['reservoir', 'block']);

function normalizeStrata(strata, sampleCount) {
  const map = new Map();
  if (!Array.isArray(strata) || strata.length === 0) {
    throw new TypeError('Input "strata" must be a non-empty array of stratum metadata');
  }
  for (const entry of strata) {
    const stratumId = entry.stratumId ?? entry.id ?? 'default';
    if (!Number.isInteger(entry.size) || entry.size <= 0) {
      throw new RangeError(`Stratum "${stratumId}" needs a positive integer size`);
    }
    map.set(stratumId, {
      stratumId,
      size: entry.size,
      pageSize: entry.pageSize ?? null,
      declaredSampleCount: entry.sampleCount ?? sampleCount ?? null,
    });
  }
  return map;
}

function validateSamples(samples, strataMap) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError('Input "samples" must be a non-empty array of replica reports');
  }
  for (const report of samples) {
    if (!report.replicaId) throw new TypeError('Every sample report needs a replicaId');
    if (!METHODS.has(report.method)) {
      throw new TypeError(`Unknown sample method "${report.method}" for replica ${report.replicaId}`);
    }
    if (!strataMap.has(report.stratumId)) {
      throw new RangeError(`Replica ${report.replicaId} references unknown stratum ${report.stratumId}`);
    }
    if (report.method === 'block' && (!Number.isInteger(report.blockSize) || report.blockSize <= 0)) {
      throw new TypeError(`Block sample ${report.replicaId} needs a positive integer blockSize`);
    }
    for (const row of report.rows ?? []) {
      if (row.key === undefined || row.key === null) {
        throw new TypeError(`Replica ${report.replicaId} contains a row without key`);
      }
      if (typeof row.value !== 'number' || !Number.isFinite(row.value)) {
        throw new TypeError(`Row ${row.key} in replica ${report.replicaId} has a non-finite value`);
      }
    }
  }
}

function declaredCountChecks(strataMap, samples) {
  const checks = [];
  for (const [stratumId, stratum] of strataMap) {
    if (stratum.declaredSampleCount === null) continue;
    const observed = new Set();
    const perReplica = [];
    for (const report of samples.filter((entry) => entry.stratumId === stratumId)) {
      observed.add(report.seed ?? report.runId ?? report.replicaId);
      perReplica.push({ replicaId: report.replicaId, rows: (report.rows ?? []).length });
    }
    const counts = perReplica.map((entry) => entry.rows);
    checks.push({
      stratumId,
      declaredSampleCount: stratum.declaredSampleCount,
      observedCounts: counts,
      matchesDeclaration: counts.every((count) => count === stratum.declaredSampleCount),
      independentRuns: observed.size,
      perReplica,
    });
  }
  return checks;
}

/**
 * Compute mergeable statistics for a relation sampled with mixed methods.
 *
 * @param {object} input
 * @param {string} input.relation relation/table name
 * @param {string} [input.method] declared default sampling method
 * @param {number} [input.sampleCount] declared per-run sample count
 * @param {Array<object>} input.strata stratum metadata ({ stratumId, size, pageSize })
 * @param {object} [input.histogram] histogram config ({ binCount | binEdges })
 * @param {Array<object>} input.samples replica sample reports
 * @param {string} input.version payload/schema version
 * @param {object} [input.options] confidence, tolerances and target relative error
 * @returns {object} mergeable statistics, CIs, conflicts, error estimates and resample range
 */
export function computeMergeableStats(input) {
  if (!input || typeof input !== 'object') throw new TypeError('Input object is required');
  const {
    relation,
    method = null,
    sampleCount = null,
    strata,
    histogram = null,
    samples,
    version,
    options = {},
  } = input;
  if (!relation) throw new TypeError('Input "relation" is required');
  if (!version) throw new TypeError('Input "version" is required');
  const confidence = options.confidence ?? 0.95;
  const tolerance = {
    duplicateRate: options.tolerance?.duplicateRate ?? 0.05,
    histogram: options.tolerance?.histogram ?? 0.1,
    skew: options.tolerance?.skew ?? 0.5,
  };

  const strataMap = normalizeStrata(strata, sampleCount);
  validateSamples(samples, strataMap);

  const totalSize = [...strataMap.values()].reduce((sum, entry) => sum + entry.size, 0);
  const dedupViews = dedupeSamples(strataMap, samples);
  const naive = replicaNaiveStats(samples);
  const naiveByStratum = new Map(
    [...strataMap.keys()].map((stratumId) => {
      const pooled = samples
        .filter((report) => report.stratumId === stratumId)
        .flatMap((report) => (report.rows ?? []).map((row) => row.value));
      return [stratumId, {
        mean: mean(pooled),
        variance: variance(pooled),
        skewness: skewness(pooled),
        pooledRows: pooled.length,
      }];
    }),
  );

  const reportsForStratum = new Map();
  for (const report of samples) {
    if (!reportsForStratum.has(report.stratumId)) reportsForStratum.set(report.stratumId, []);
    reportsForStratum.get(report.stratumId).push(report);
  }

  const stratumResults = [...dedupViews.values()].map((view) =>
    analyzeStratum(view, strataMap.get(view.stratumId), {
      confidence,
      histogram,
      tolerance,
      reportsForStratum: reportsForStratum.get(view.stratumId) ?? [],
      naiveByStratum,
      totalSize,
    }));

  const combined = combineStrata(stratumResults, totalSize, confidence);
  const conflicts = detectConflicts({
    samples,
    dedupViews,
    stratumResults,
    naive,
    tolerance,
  });
  const errors = errorEstimates(stratumResults, combined);
  const resample = buildResamplePlan(stratumResults, {
    relativeError: options.relativeError ?? 0.05,
    confidence,
  });

  return {
    relation,
    version,
    generatedAt: new Date().toISOString(),
    input: {
      declaredMethod: method,
      declaredSampleCount: sampleCount,
      stratumCount: strataMap.size,
      replicaCount: samples.length,
      confidence,
      tolerance,
      histogramConfig: histogram,
    },
    totals: {
      declaredRows: totalSize,
      observedRows: samples.reduce((sum, report) => sum + (report.rows ?? []).length, 0),
      uniqueRows: stratumResults.reduce((sum, result) => sum + result.samples.unique, 0),
      duplicateRows: stratumResults.reduce((sum, result) => sum + result.samples.duplicates, 0),
      estimatedRows: round6([...dedupViews.values()].reduce(
        (sum, view) => sum + view.rows.reduce((inner, row) => inner + row.weight, 0),
        0,
      )),
    },
    combined,
    strata: stratumResults,
    conflicts,
    declaredSampleChecks: declaredCountChecks(strataMap, samples),
    replicaStats: naive.perReplica,
    errorEstimates: errors,
    resample,
  };
}
