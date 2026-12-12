// A count of the steps a reading takes, for the tests beside stamp.mjs that check how the time
// to read a trace grows with its length. A count, not a clock, so a busy machine does not change it.

/**
 * Runs `read` and counts the steps it takes: each value an iterator gives, each lookup in a
 * Map, Set, WeakMap or WeakSet, and each element an array method passes over. A count, not a
 * clock, so a busy machine does not change it. A reading whose time grows with the square of
 * its length walks its collections that much more, so the count grows with the square too.
 * `read` must be synchronous: the built-ins are wrapped while it runs and put back after.
 */
export function countSteps(read) {
  let steps = 0;
  const saved = [];
  const wrap = (proto, name, cost = () => 1) => {
    const original = proto[name];
    saved.push([proto, name, original]);
    proto[name] = function (...args) {
      steps += cost(this);
      return original.apply(this, args);
    };
  };
  for (const it of [[].values(), new Map().values(), new Set().values()]) wrap(Object.getPrototypeOf(it), 'next');
  for (const name of ['get', 'set', 'has', 'delete']) {
    wrap(Map.prototype, name);
    wrap(WeakMap.prototype, name);
  }
  for (const name of ['add', 'has', 'delete']) {
    wrap(Set.prototype, name);
    wrap(WeakSet.prototype, name);
  }
  for (const name of ['every', 'filter', 'find', 'findIndex', 'forEach', 'includes', 'indexOf', 'join', 'lastIndexOf', 'map', 'reduce', 'slice', 'some']) {
    wrap(Array.prototype, name, (array) => array.length);
  }
  let value;
  try {
    value = read();
  } finally {
    const counted = steps;
    for (let i = saved.length - 1; i >= 0; i--) saved[i][0][saved[i][1]] = saved[i][2];
    steps = counted;
  }
  return { value, steps };
}
