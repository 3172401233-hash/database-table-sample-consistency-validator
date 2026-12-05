import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeMergeableStats } from '../index.js';
import { reservoirSample, buildPopulation } from './fixtures/population.js';

describe('edge cases', () => {
  it('treats identical same-seed replicas as one capture group and reports every duplicate', () => {
    const { strata, rowsByStratum } = buildPopulation();
    const cold = rowsByStratum.get('cold');
    const rows = reservoirSample(cold, 25, 777);
    const samples = [
      { replicaId: 'a', stratumId: 'cold', method: 'reservoir', seed: 777, sampleCount: 25, rows },
      {
        replicaId: 'b-late',
        stratumId: 'cold',
        method: 'reservoir',
        seed: 777,
        sampleCount: 25,
        rows: rows.map((row) => ({ ...row })),
      },
    ];
    const result = computeMergeableStats({
      relation: 't',
      strata: [strata[1]],
      samples,
      version: 'v1',
    });
    const coldResult = result.strata[0];
    assert.equal(coldResult.samples.rawSeen, 50);
    assert.equal(coldResult.samples.unique, 25);
    assert.equal(coldResult.samples.duplicates, 25);
    assert.equal(coldResult.captureGroups.length, 1);
    assert.equal(coldResult.captureGroups[0].inclusionProbability, 25 / 400);
    assert.deepEqual(coldResult.methods, ['reservoir']);
    assert.equal(result.conflicts.summary.mixedMethodStrata.length, 0);
  });

  it('handles a stratum observed by only one replica with a finite interval', () => {
    const { strata, rowsByStratum } = buildPopulation();
    const result = computeMergeableStats({
      relation: 't',
      strata: [strata[0]],
      samples: [{
        replicaId: 'solo',
        stratumId: 'hot',
        method: 'reservoir',
        seed: 9,
        sampleCount: 20,
        rows: reservoirSample(rowsByStratum.get('hot'), 20, 9),
      }],
      version: 'v1',
      options: { confidence: 0.9 },
    });
    const hot = result.strata[0];
    assert.ok(Number.isFinite(hot.estimate.ciMean.lower));
    assert.equal(hot.estimate.ciMean.level, 0.9);
    assert.ok(result.resample.strata[0].requiredN >= 1);
  });

  it('requires positive stratum sizes and block sizes', () => {
    const { strata, rowsByStratum } = buildPopulation();
    assert.throws(
      () => computeMergeableStats({
        relation: 't',
        version: 'v1',
        strata: [{ stratumId: 'hot', size: 0 }],
        samples: [],
      }),
      /positive integer size/,
    );
    assert.throws(
      () => computeMergeableStats({
        relation: 't',
        version: 'v1',
        strata,
        samples: [{
          replicaId: 'bad-block',
          stratumId: 'hot',
          method: 'block',
          rows: rowsByStratum.get('hot').slice(0, 4),
        }],
      }),
      /needs a positive integer blockSize/,
    );
  });

  it('marks uncovered strata as non-estimable instead of emitting NaN intervals', () => {
    const { strata, rowsByStratum } = buildPopulation();
    const result = computeMergeableStats({
      relation: 't',
      strata,
      version: 'v1',
      samples: [{
        replicaId: 'only-hot',
        stratumId: 'hot',
        method: 'reservoir',
        seed: 5,
        sampleCount: 20,
        rows: reservoirSample(rowsByStratum.get('hot'), 20, 5),
      }],
    });
    const cold = result.strata.find((entry) => entry.stratumId === 'cold');
    assert.equal(cold.samples.unique, 0);
    assert.match(cold.warning, /not estimable/);
    assert.deepEqual(result.combined.uncoveredStrata, ['cold']);
    assert.equal(result.combined.coveredSize, 200);
    assert.equal(result.resample.strata.find((entry) => entry.stratumId === 'cold').requiredN, 400);
  });
});
