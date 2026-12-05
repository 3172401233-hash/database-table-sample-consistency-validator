import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeMergeableStats } from '../index.js';
import {
  blockSample,
  buildPopulation,
  reservoirSample,
} from './fixtures/population.js';

function buildMixedInputs() {
  const { strata, rowsByStratum } = buildPopulation();
  const hot = rowsByStratum.get('hot');
  const cold = rowsByStratum.get('cold');

  const reservoirHot = reservoirSample(hot, 30, 101);
  const blockHot = blockSample(hot, 20, 2, 202);
  const reservoirCold = reservoirSample(cold, 40, 303);
  const blockCold = blockSample(cold, 40, 1, 404);

  const samples = [
    {
      replicaId: 'r1',
      stratumId: 'hot',
      method: 'reservoir',
      seed: 101,
      sampleCount: 30,
      rows: reservoirHot,
    },
    {
      replicaId: 'r2',
      stratumId: 'hot',
      method: 'block',
      seed: 202,
      blockSize: 20,
      sampleCount: blockHot.length,
      rows: blockHot,
    },
    {
      replicaId: 'r3',
      stratumId: 'cold',
      method: 'reservoir',
      seed: 303,
      sampleCount: 40,
      rows: reservoirCold,
    },
    {
      replicaId: 'r4',
      stratumId: 'cold',
      method: 'block',
      seed: 404,
      blockSize: 40,
      sampleCount: blockCold.length,
      rows: blockCold,
    },
  ];

  return {
    input: {
      relation: 'orders.events',
      method: 'mixed',
      sampleCount: 40,
      strata,
      histogram: { binCount: 5 },
      samples,
      version: 'v2026-12-06',
      options: { confidence: 0.95, relativeError: 0.05 },
    },
    population: { strata, rowsByStratum },
  };
}

describe('computeMergeableStats', () => {
  it('merges mixed reservoir and block samples using inclusion probabilities instead of raw counts', () => {
    const { input } = buildMixedInputs();
    const result = computeMergeableStats(input);

    assert.equal(result.relation, 'orders.events');
    assert.equal(result.version, 'v2026-12-06');
    assert.equal(result.combined.totalSize, 600);
    assert.deepEqual(
      result.conflicts.summary.mixedMethodStrata.sort(),
      ['cold', 'hot'],
    );

    const hot = result.strata.find((entry) => entry.stratumId === 'hot');
    assert.deepEqual(hot.methods, ['block', 'reservoir']);
    assert.ok(hot.samples.unique <= hot.samples.rawSeen);
    assert.ok(hot.samples.effectiveN > 0);
    assert.ok(hot.samples.effectiveN <= hot.samples.unique);
    assert.ok(hot.samples.deff >= 1);
    assert.ok(hot.estimate.ciMean.lower <= hot.estimate.mean);
    assert.ok(hot.estimate.ciMean.upper >= hot.estimate.mean);
    assert.ok(hot.estimate.ciTotal.lower <= hot.estimate.total);

    for (const row of result.strata.flatMap((entry) => entry.captureGroups)) {
      assert.ok(row.inclusionProbability > 0 && row.inclusionProbability <= 1);
    }

    assert.ok(result.errorEstimates.overall.relativeSE > 0);
    assert.ok(result.errorEstimates.overall.ciMean.lower < result.combined.mean);
    assert.ok(result.errorEstimates.overall.ciMean.upper > result.combined.mean);
    assert.equal(result.resample.strata.length, 2);
    for (const plan of result.resample.strata) {
      assert.ok(plan.requiredN >= 1);
      assert.ok(plan.additionalSamples.min <= plan.additionalSamples.max);
      assert.ok(['reservoir', 'block'].includes(plan.recommendedMethod));
    }
    assert.ok(result.resample.totalAdditional.max >= result.resample.totalAdditional.min);
  });

  it('removes duplicate rows from repeated replicas without inflating inclusion probability', () => {
    const { input } = buildMixedInputs();
    const repeated = input.samples[0];
    const expectedDuplicates = repeated.rows.length;
    input.samples.push({
      ...repeated,
      replicaId: 'r5-late-retry',
      rows: repeated.rows.map((row) => ({ ...row })),
    });
    const baseline = computeMergeableStats(buildMixedInputs().input);
    const result = computeMergeableStats(input);

    const baselineHot = baseline.strata.find((entry) => entry.stratumId === 'hot');
    const hot = result.strata.find((entry) => entry.stratumId === 'hot');
    assert.equal(hot.samples.unique, baselineHot.samples.unique);
    assert.equal(hot.samples.rawSeen, baselineHot.samples.rawSeen + expectedDuplicates);
    assert.equal(hot.samples.duplicates, baselineHot.samples.duplicates + expectedDuplicates);
    assert.equal(hot.captureGroups.length, baselineHot.captureGroups.length);
    assert.equal(hot.estimate.mean, baselineHot.estimate.mean);
    assert.equal(hot.estimate.total, baselineHot.estimate.total);
    assert.deepEqual(
      hot.captureGroups.map((group) => group.inclusionProbability),
      baselineHot.captureGroups.map((group) => group.inclusionProbability),
    );
    assert.ok(hot.estimate.ciMean.lower < hot.estimate.mean);

    const duplicateConflict = result.conflicts.conflicts
      .find((entry) => entry.type === 'DUPLICATE_ROWS' && entry.stratumId === 'hot');
    assert.ok(duplicateConflict);
    assert.equal(
      duplicateConflict.duplicateCount,
      baselineHot.samples.duplicates + expectedDuplicates,
    );
    assert.ok(duplicateConflict.duplicateRate > 0);
    assert.equal(
      result.totals.duplicateRows,
      baseline.totals.duplicateRows + expectedDuplicates,
    );
  });

  it('flags skew bias caused by naive count-based pooling versus weighted estimation', () => {
    const { input, population } = buildMixedInputs();
    const result = computeMergeableStats(input);
    const hot = result.strata.find((entry) => entry.stratumId === 'hot');

    assert.ok(hot.skewBias);
    assert.notEqual(hot.skewBias.naiveSkewness, hot.skewBias.weightedSkewness);
    assert.ok(Number.isFinite(hot.skewBias.absBias));

    const trueHot = population.rowsByStratum.get('hot').map((row) => row.value);
    const trueMean = trueHot.reduce((sum, value) => sum + value, 0) / trueHot.length;
    const weightedError = Math.abs(hot.estimate.mean - trueMean);

    const naivePooled = input.samples
      .filter((report) => report.stratumId === 'hot')
      .flatMap((report) => report.rows.map((row) => row.value));
    const naiveMean = naivePooled.reduce((sum, value) => sum + value, 0) / naivePooled.length;
    const naiveError = Math.abs(naiveMean - trueMean);
    assert.ok(weightedError <= naiveError + 1.5);
    assert.ok(hot.estimate.ciMean.lower < hot.estimate.mean);
    assert.ok(hot.estimate.ciMean.upper > hot.estimate.mean);
    assert.ok(Math.abs(hot.estimate.skewness) < 10);
    assert.ok(hot.skewBias.absBias >= 0);
    assert.ok(hot.estimate.total > 0 && Number.isFinite(hot.estimate.htTotal));

    assert.ok(Number.isFinite(hot.pageSkew.pageMeanSkewness));
    assert.ok(hot.pageSkew.observedPages >= 1);
    assert.ok(hot.pageSkew.hotPageShare > 0 && hot.pageSkew.hotPageShare <= 1);
  });

  it('merges weighted histograms and reports per-bin drift against replica histograms', () => {
    const { input } = buildMixedInputs();
    input.samples[0].histogram = [
      { binStart: 0, binEnd: 25, count: 28 },
      { binStart: 25, binEnd: 50, count: 1 },
      { binStart: 50, binEnd: 75, count: 0 },
      { binStart: 75, binEnd: 100, count: 1 },
      { binStart: 100, binEnd: 125, count: 0 },
    ];
    const result = computeMergeableStats(input);
    const hot = result.strata.find((entry) => entry.stratumId === 'hot');

    assert.equal(hot.histogram.bins.length, 5);
    const totalProportion = hot.histogram.bins.reduce((sum, bin) => sum + bin.proportion, 0);
    assert.ok(Math.abs(totalProportion - 1) < 1e-9);
    for (const bin of hot.histogram.bins) {
      assert.ok(bin.ci.lower >= 0 && bin.ci.upper <= 1);
      assert.ok(bin.ci.lower <= bin.proportion + 1e-9);
      assert.ok(bin.ci.upper >= bin.proportion - 1e-9);
    }
    assert.ok(hot.histogram.maxBinDiff >= 0);
    assert.ok(hot.histogram.replicaDiffs.some((entry) => entry.replicaId === 'r1'));
  });

  it('reports resample ranges that stay inside stratum capacity', () => {
    const { input } = buildMixedInputs();
    const result = computeMergeableStats(input);
    for (const plan of result.resample.strata) {
      const stratum = input.strata.find((entry) => entry.stratumId === plan.stratumId);
      assert.ok(plan.requiredN <= stratum.size);
      assert.ok(plan.additionalSamples.min >= 0);
      assert.ok(plan.additionalSamples.max >= 0);
      assert.ok(plan.additionalSamples.max <= stratum.size);
      assert.ok(plan.targetRelativeError === 0.05);
    }
    assert.ok(result.resample.totalRequiredN > 0);
  });

  it('rejects invalid methods, unknown strata and rows without keys', () => {
    const { input } = buildMixedInputs();
    assert.throws(
      () => computeMergeableStats({
        ...input,
        samples: [{ ...input.samples[0], method: 'coin-flip' }],
      }),
      /Unknown sample method/,
    );
    const brokenStrata = {
      ...input,
      samples: [{ ...input.samples[0], stratumId: 'missing' }],
    };
    assert.throws(() => computeMergeableStats(brokenStrata), /unknown stratum/);
    const brokenRow = {
      ...input,
      samples: [{
        ...input.samples[0],
        rows: [{ value: 1 }],
      }],
    };
    assert.throws(() => computeMergeableStats(brokenRow), /without key/);
    assert.throws(
      () => computeMergeableStats({ ...input, version: '' }),
      /"version" is required/,
    );
  });
});
