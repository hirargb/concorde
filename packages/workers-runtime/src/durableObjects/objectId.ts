import * as NodeCrypto from "node:crypto";

const ID = /^[0-9a-f]{64}$/i;
/** The last part of an ID proves to which class it belongs. */
const PROOF_LENGTH = 16;

export class DurableObjectId {
  readonly name?: string;
  readonly #hex: string;

  constructor(hex: string, name?: string) {
    this.#hex = hex;
    if (name !== undefined) this.name = name;
  }

  toString(): string {
    return this.#hex;
  }

  equals(other: unknown): boolean {
    return other instanceof DurableObjectId && other.#hex === this.#hex;
  }
}

const withProof = (className: string, start: string) =>
  start + NodeCrypto.hash("sha256", `${className}\0${start}`).slice(0, PROOF_LENGTH);

const startOf = (hex: string) => hex.slice(0, -PROOF_LENGTH);

export function idFromName(className: string, name: string): DurableObjectId {
  const hex = withProof(
    className,
    startOf(NodeCrypto.hash("sha256", `${className}\0name\0${name}`)),
  );
  return new DurableObjectId(hex, name);
}

export const createId = (className: string) =>
  new DurableObjectId(withProof(className, startOf(NodeCrypto.randomBytes(32).toString("hex"))));

export function idFromString(className: string, text: string): DurableObjectId {
  if (!ID.test(text)) {
    throw new TypeError("Invalid Durable Object ID: must be 64 hex digits");
  }
  const hex = text.toLowerCase();
  if (withProof(className, startOf(hex)) !== hex) {
    throw new TypeError("Durable Object ID is not valid for this namespace.");
  }
  return new DurableObjectId(hex);
}
