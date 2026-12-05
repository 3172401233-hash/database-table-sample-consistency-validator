export function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeRow(key, value, pageId) {
  return { key, value, pageId };
}

export function buildPopulation() {
  const strata = [
    { stratumId: 'hot', size: 200, pageSize: 20 },
    { stratumId: 'cold', size: 400, pageSize: 40 },
  ];
  const rowsByStratum = new Map();
  const random = mulberry32(20261206);

  const hot = [];
  for (let index = 0; index < 200; index += 1) {
    const pageId = `hot-page-${Math.floor(index / 20)}`;
    const heavy = index % 20 === 0 ? 80 + random() * 40 : 10 + random() * 15;
    hot.push(makeRow(`hot-${index}`, Number(heavy.toFixed(4)), pageId));
  }
  const cold = [];
  for (let index = 0; index < 400; index += 1) {
    const pageId = `cold-page-${Math.floor(index / 40)}`;
    cold.push(makeRow(`cold-${index}`, Number((5 + random() * 10).toFixed(4)), pageId));
  }
  rowsByStratum.set('hot', hot);
  rowsByStratum.set('cold', cold);
  return { strata, rowsByStratum };
}

export function reservoirSample(rows, count, seed) {
  const random = mulberry32(seed);
  const reservoir = rows.slice(0, count).map((row) => ({ ...row }));
  for (let index = count; index < rows.length; index += 1) {
    const slot = Math.floor(random() * (index + 1));
    if (slot < count) reservoir[slot] = { ...rows[index] };
  }
  return reservoir;
}

export function blockSample(rows, blockSize, blockCount, seed) {
  const random = mulberry32(seed);
  const pageCount = Math.ceil(rows.length / blockSize);
  const picked = new Set();
  while (picked.size < Math.min(blockCount, pageCount)) {
    picked.add(Math.floor(random() * pageCount));
  }
  return [...picked].flatMap((pageIndex) =>
    rows
      .slice(pageIndex * blockSize, (pageIndex + 1) * blockSize)
      .map((row) => ({ ...row })));
}
