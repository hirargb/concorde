/** Remembers the globals now. The returned function brings them back after a test file. */
export function rememberGlobals(): () => void {
  const pristine = new Map(
    Reflect.ownKeys(globalThis).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  return () => {
    for (const key of Reflect.ownKeys(globalThis)) {
      const isAdded = !pristine.has(key);
      // Node adds a few hidden globals on first use, and those cannot be deleted.
      if (isAdded && Object.getOwnPropertyDescriptor(globalThis, key)?.configurable) {
        Reflect.deleteProperty(globalThis, key);
      }
    }
    for (const [key, original] of pristine) {
      if (!original?.configurable) continue;
      const current = Object.getOwnPropertyDescriptor(globalThis, key);
      const isSame = current?.value === original.value && current?.get === original.get;
      if (!isSame) Object.defineProperty(globalThis, key, original);
    }
  };
}
