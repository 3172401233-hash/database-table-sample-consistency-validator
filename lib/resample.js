import { normalQuantile, round6 } from './math.js';

/**
 * Required sample size for a target relative error at the given confidence,
 * scaled by the block-sampling design effect and corrected with the finite
 * population correction:
 *   n0 = z^2 * s^2 / (e^2 * mean^2), n = n0 / (1 + n0 / N) * deff
 */
function requiredSampleSize({ size, mean, variance, deff, relativeError, confidence }) {
  if (!Number.isFinite(mean) || !Number.isFinite(variance) || variance <= 0 || mean === 0) {
    return { requiredN: size, achievableRelativeError: null, wellPosed: false };
  }
  const z = normalQuantile((1 + confidence) / 2);
  const n0 = (z * z * variance) / ((relativeError * mean) ** 2);
  const finiteCorrected = n0 / (1 + n0 / size);
  const requiredN = Math.min(size, Math.ceil(finiteCorrected * deff));
  const achievableRelativeError = (z / Math.sqrt(finiteCorrected)) *
    Math.sqrt(variance) / Math.abs(mean);
  return {
    requiredN,
    achievableRelativeError: round6(achievableRelativeError),
    wellPosed: true,
  };
}

export function buildResamplePlan(stratumResults, options = {}) {
  const relativeError = options.relativeError ?? 0.05;
  const confidence = options.confidence ?? 0.95;
  const strata = stratumResults.map((result) => {
    const size = result.stratumSize;
    const currentEffectiveN = result.samples.effectiveN;
    const deff = result.samples.deff;
    const { requiredN, achievableRelativeError, wellPosed } = requiredSampleSize({
      size,
      mean: result.estimate.mean,
      variance: result.estimate.variance,
      deff,
      relativeError,
      confidence,
    });
    const additionalMin = Math.max(0, requiredN - Math.floor(currentEffectiveN));
    const additionalMax = Math.max(0, size - result.samples.unique);
    const meetsTarget = currentEffectiveN >= requiredN;
    const recommendMethod = deff > 1.5 || result.samples.icc > 0.1 ? 'reservoir' : 'block';
    return {
      stratumId: result.stratumId,
      stratumSize: size,
      methodsObserved: result.methods,
      currentEffectiveN: round6(currentEffectiveN),
      deff: round6(deff),
      requiredN,
      additionalSamples: {
        min: additionalMin,
        max: additionalMax,
      },
      targetRelativeError: relativeError,
      achievableRelativeError,
      meetsTarget,
      recommendedMethod: recommendMethod,
      reason: !wellPosed
        ? 'Variance or mean not estimable from current samples; full-stratum resample recommended'
        : recommendMethod === 'reservoir'
          ? `Block clustering inflates variance (DEFF=${round6(deff)}); reservoir sampling reduces page skew`
          : `Block sampling remains efficient (DEFF=${round6(deff)}); continue block draws`,
    };
  });

  return {
    confidence,
    targetRelativeError: relativeError,
    totalRequiredN: strata.reduce((sum, entry) => sum + entry.requiredN, 0),
    totalAdditional: {
      min: strata.reduce((sum, entry) => sum + entry.additionalSamples.min, 0),
      max: strata.reduce((sum, entry) => sum + entry.additionalSamples.max, 0),
    },
    strata,
  };
}

export function errorEstimates(stratumResults, combined) {
  return {
    overall: {
      mean: combined.mean,
      relativeSE: combined.mean !== 0 ? round6(combined.se / Math.abs(combined.mean)) : null,
      se: combined.se,
      ciMean: combined.ciMean,
      totalSE: combined.ciTotal.se,
      ciTotal: combined.ciTotal,
      df: combined.df,
    },
    strata: stratumResults.map((result) => ({
      stratumId: result.stratumId,
      mean: result.estimate.mean,
      se: result.estimate.se,
      relativeSE: result.estimate.mean !== 0
        ? round6(result.estimate.se / Math.abs(result.estimate.mean))
        : null,
      ciMean: result.estimate.ciMean,
      totalSE: result.estimate.totalSE,
      ciTotal: result.estimate.ciTotal,
      fpc: result.estimate.fpc,
      df: result.estimate.df,
      deff: result.samples.deff,
      effectiveN: result.samples.effectiveN,
    })),
  };
}
