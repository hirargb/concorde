/** Replaces properties of an object and can put all of them back. */
export class Stubs<Target extends object> {
  readonly #target: Target;
  readonly #originals = new Map<string, PropertyDescriptor | undefined>();

  constructor(target: Target) {
    this.#target = target;
  }

  set(name: string, value: unknown): void {
    if (!this.#originals.has(name)) {
      this.#originals.set(name, Object.getOwnPropertyDescriptor(this.#target, name));
    }
    if (value === undefined && this.#target === process.env) {
      Reflect.deleteProperty(this.#target, name);
      return;
    }
    Object.defineProperty(this.#target, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }

  restore(): void {
    for (const [name, descriptor] of this.#originals) {
      if (descriptor) Object.defineProperty(this.#target, name, descriptor);
      else Reflect.deleteProperty(this.#target, name);
    }
    this.#originals.clear();
  }
}
