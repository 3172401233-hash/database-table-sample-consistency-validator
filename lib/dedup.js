import { clusterDesignEffect, effectiveSampleSize } from './math.js';

/**
 * A capture group identifies one independent sampling design touching a stratum:
 * every (method, seed/run, blockSize) combination draws independently, while
 * replicas that repeat the same design (same seed) must not inflate coverage.
 */
function captureGroupId(report, stratumId) {
  const seed = report.seed ?? report.runId ?? report.replicaId ?? 'default';
  const blockSize = report.blockSize ?? 0;
  return `${stratumId}|${report.method}|${seed}|${blockSize}`;
}

function groupInclusionProbability(group, stratumSize) {
  const sampledCount = group.sampleCount;
  if (stratumSize <= 0 || sampledCount <= 0) return 0;
  const n = Math.min(sampledCount, stratumSize);
  if (group.method === 'block') {
    const blockSize = group.blockSize ?? n;
    const effectiveDraws = Math.ceil(n / Math.max(1, blockSize));
    return Math.min(1, effectiveDraws * blockSize / stratumSize);
  }
  return Math.min(1, n / stratumSize);
}

/**
 * Deduplicate rows across replicas and compute each surviving row's marginal
 * inclusion probability from the union of independent capture groups.
 *
 * @param {Map<string, object>} strataMap normalized stratum metadata
 * @param {Array<object>} samples replica sample reports
 * @returns {Map<string, object>} per-stratum dedup view
 */
export function dedupeSamples(strataMap, samples) {
  const result = new Map();

  for (const [stratumId, stratum] of strataMap) {
    result.set(stratumId, {
      stratumId,
      stratumSize: stratum.size,
      rows: new Map(),
      groups: new Map(),
      duplicateRows: [],
      totalSeen: 0,
      duplicateCount: 0,
      replicaCount: 0,
    });
  }

  for (const report of samples) {
    const stratumId = report.stratumId;
    const view = result.get(stratumId);
    if (!view) {
      throw new RangeError(`Sample references unknown stratum "${stratumId}"`);
    }
    view.replicaCount += 1;
    const groupId = captureGroupId(report, stratumId);
    if (!view.groups.has(groupId)) {
      view.groups.set(groupId, {
        id: groupId,
        method: report.method,
        seed: report.seed ?? report.runId ?? report.replicaId ?? 'default',
        blockSize: report.blockSize ?? null,
        sampleCount: 0,
        replicas: [],
      });
    }
    const group = view.groups.get(groupId);
    group.replicas.push(report.replicaId);

    for (const row of report.rows ?? []) {
      view.totalSeen += 1;
      const existing = view.rows.get(row.key);
      if (existing) {
        view.duplicateCount += 1;
        existing.seenBy.add(report.replicaId);
        existing.groupIds.add(groupId);
        if (!existing.pageIds.includes(row.pageId)) existing.pageIds.push(row.pageId);
        view.duplicateRows.push({
          key: row.key,
          stratumId,
          replicaId: report.replicaId,
          method: report.method,
        });
      } else {
        view.rows.set(row.key, {
          key: row.key,
          value: row.value,
          stratumId,
          pageId: row.pageId ?? null,
          pageIds: [row.pageId],
          seenBy: new Set([report.replicaId]),
          groupIds: new Set([groupId]),
        });
      }
    }
    const uniqueInGroup = new Set((report.rows ?? []).map((row) => row.key)).size;
    group.sampleCount = Math.max(group.sampleCount, uniqueInGroup);
  }

  for (const view of result.values()) {
    const groupList = [...view.groups.values()].map((group) => ({
      ...group,
      pi: groupInclusionProbability(group, view.stratumSize),
      replicas: [...new Set(group.replicas)],
    }));
    const rows = [];
    for (const row of view.rows.values()) {
      const missProduct = [...row.groupIds].reduce((product, groupId) => {
        const group = groupList.find((entry) => entry.id === groupId);
        return product * (1 - (group?.pi ?? 0));
      }, 1);
      const inclusionProbability = Math.min(1, 1 - missProduct);
      rows.push({
        ...row,
        seenBy: [...row.seenBy],
        groupIds: [...row.groupIds],
        inclusionProbability,
        weight: inclusionProbability > 0 ? 1 / inclusionProbability : 0,
      });
    }
    rows.sort((left, right) => left.key.localeCompare(right.key));

    let cluster = { icc: 0, deff: 1, avgClusterSize: 1 };
    const blockGroups = groupList.filter((group) => group.method === 'block');
    if (blockGroups.length > 0) {
      const blockOnlyRows = [];
      for (const report of samples.filter((entry) => entry.stratumId === view.stratumId && entry.method === 'block')) {
        const fallbackSize = report.blockSize ?? 1;
        (report.rows ?? []).forEach((row, index) => {
          blockOnlyRows.push({
            value: row.value,
            pageId: row.pageId ?? `${report.replicaId}-page-${Math.floor(index / fallbackSize)}`,
          });
        });
      }
      cluster = blockOnlyRows.length >= 4 && new Set(blockOnlyRows.map((row) => row.pageId)).size >= 2
        ? clusterDesignEffect(blockOnlyRows)
        : { icc: 0, deff: 1, avgClusterSize: blockGroups[0]?.blockSize ?? 1 };
    }

    const weights = rows.map((row) => row.weight);
    const kishN = effectiveSampleSize(weights, 1);
    const effectiveN = effectiveSampleSize(weights, cluster.deff);

    view.groups = groupList;
    view.rows = rows;
    view.design = {
      methods: [...new Set(groupList.map((group) => group.method))].sort(),
      deff: cluster.deff,
      icc: cluster.icc,
      avgClusterSize: cluster.avgClusterSize,
      kishEffectiveN: kishN,
      effectiveN,
      rawUniqueN: rows.length,
      rawSeenN: view.totalSeen,
    };
  }

  return result;
}
