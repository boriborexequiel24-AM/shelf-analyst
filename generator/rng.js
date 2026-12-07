// Seeded random numbers: the same seed always produces the same store.

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createRng(seed) {
  const next = mulberry32(seed);

  const rng = {
    next,
    /** Integer in [min, max], inclusive. */
    int(min, max) {
      return min + Math.floor(next() * (max - min + 1));
    },
    chance(p) {
      return next() < p;
    },
    normal(mean = 0, sd = 1) {
      const u = 1 - next();
      const v = next();
      return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    poisson(lambda) {
      if (lambda > 60) return Math.max(0, Math.round(rng.normal(lambda, Math.sqrt(lambda))));
      const limit = Math.exp(-lambda);
      let k = 0;
      let p = 1;
      do {
        k += 1;
        p *= next();
      } while (p > limit);
      return k - 1;
    },
    pick(items) {
      return items[Math.floor(next() * items.length)];
    },
    /** Pick from [{ item, weight }], ignoring zero weights. Returns null if nothing is pickable. */
    weighted(entries) {
      let total = 0;
      for (const e of entries) total += e.weight;
      if (total <= 0) return null;
      let r = next() * total;
      for (const e of entries) {
        r -= e.weight;
        if (r < 0 && e.weight > 0) return e.item;
      }
      for (let i = entries.length - 1; i >= 0; i -= 1) if (entries[i].weight > 0) return entries[i].item;
      return null;
    },
  };
  return rng;
}

module.exports = { createRng };
