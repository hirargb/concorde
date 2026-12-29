const RealDate = Date;

/** A Date that reads the current time from now(). Every other use is the real Date. */
export function createDate(now: () => number): DateConstructor {
  const read = () => Math.floor(now());
  let currentNow: () => number = read;
  const date: DateConstructor = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      if (args.length === 0) return new RealDate(read());
      return Reflect.construct(target, args, newTarget === date ? target : newTarget);
    },
    apply: () => new RealDate(read()).toString(),
    // Date.now can be replaced by a spy, and the spy must not reach the real Date.
    get: (target, key) => (key === "now" ? currentNow : Reflect.get(target, key)),
    set(target, key, value) {
      if (key !== "now") return Reflect.set(target, key, value);
      currentNow = value;
      return true;
    },
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return key === "now" && descriptor ? { ...descriptor, value: currentNow } : descriptor;
    },
    defineProperty(target, key, descriptor) {
      if (key !== "now") return Reflect.defineProperty(target, key, descriptor);
      currentNow = descriptor.value;
      return true;
    },
  });
  return date;
}
