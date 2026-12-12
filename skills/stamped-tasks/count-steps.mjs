// A count of the steps a reading takes, for the tests beside stamp.mjs that check how the time
// to read a trace grows with its length. A count, not a clock, so a busy machine does not change it.

/**
 * Runs `read` and counts the steps it takes:
 * - each value an iterator or a generator gives, and each lookup in a Map, Set, WeakMap or WeakSet,
 * - each element an array method passes over or moves, as `includes`, `slice` and `shift` do,
 * - each character a string method passes over, and each a regular expression passes over from
 *   where it starts to the end of its match, or to the end of the string where it finds none.
 * A count, not a clock, so a busy machine does not change it. A reading whose time grows with
 * the square of its length almost always does so through these, so the count grows with the
 * square too. It does not see a loop that only indexes an array or a string, as `a[i]` does.
 * `read` must be synchronous: the built-ins are wrapped while it runs and put back after.
 */
export function countSteps(read) {
  let steps = 0;
  const saved = [];
  const wrap = (proto, name, cost = () => 1) => {
    const original = proto[name];
    saved.push([proto, name, original]);
    proto[name] = function (...args) {
      steps += cost(this, args);
      return original.apply(this, args);
    };
  };
  const generator = Object.getPrototypeOf(function* () {}).prototype;
  const iterators = [[].values(), new Map().values(), new Set().values(), ''[Symbol.iterator]()].map((it) => Object.getPrototypeOf(it));
  for (const proto of [...iterators, generator]) wrap(proto, 'next');
  for (const name of ['get', 'set', 'has', 'delete']) {
    wrap(Map.prototype, name);
    wrap(WeakMap.prototype, name);
  }
  for (const name of ['add', 'has', 'delete']) {
    wrap(Set.prototype, name);
    wrap(WeakSet.prototype, name);
  }
  const ARRAY = ['concat', 'copyWithin', 'every', 'fill', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flat', 'flatMap', 'forEach', 'includes', 'indexOf', 'join', 'lastIndexOf', 'map', 'reduce', 'reduceRight', 'reverse', 'shift', 'slice', 'some', 'sort', 'splice', 'unshift'];
  for (const name of ARRAY) wrap(Array.prototype, name, (array) => array.length);
  const STRING = ['endsWith', 'includes', 'indexOf', 'lastIndexOf', 'match', 'matchAll', 'padEnd', 'padStart', 'repeat', 'replace', 'replaceAll', 'search', 'slice', 'split', 'startsWith', 'substring', 'toLowerCase', 'toUpperCase', 'trim', 'trimEnd', 'trimStart'];
  for (const name of STRING) wrap(String.prototype, name, (string) => string.length);
  // A regular expression is counted once it has run, by how far it went. String methods that
  // take one, such as split, matchAll and a global replace, run it once for each match.
  for (const name of ['exec', 'test']) {
    const original = RegExp.prototype[name];
    saved.push([RegExp.prototype, name, original]);
    RegExp.prototype[name] = function (input) {
      const string = String(input);
      const moves = this.global || this.sticky;
      const start = moves ? Math.min(this.lastIndex, string.length) : 0;
      const result = original.call(this, input);
      const end = !result ? (this.sticky ? start + 1 : string.length) : moves ? this.lastIndex : result === true ? string.length : result.index + result[0].length;
      steps += Math.max(1, end - start);
      return result;
    };
  }
  // The setup above walked arrays through the wrapped iterator. Those steps are not the read's.
  steps = 0;
  let value;
  try {
    value = read();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) saved[i][0][saved[i][1]] = saved[i][2];
  }
  return { value, steps };
}
