import { afterAll, expect } from "vitest";

import answers from "./answers.json";

const seen: Record<string, unknown> = {};

/** Turns any value into JSON that still shows its type. Folders and SQL offsets are left out. */
function plain(value: any): any {
  if (value === undefined) return "undefined";
  if (typeof value === "function") return "function";
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Map) return { map: [...value].map(plain) };
  if (value instanceof ArrayBuffer) return { buffer: [...new Uint8Array(value)] };
  if (value instanceof Date) return { date: Number(value) };
  if (Array.isArray(value)) return value.map(plain);
  if (Object.getPrototypeOf(value) !== Object.prototype) return { class: value.constructor.name };
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
}

const withoutPlaces = (text: string) =>
  text.replace(/\S*\/src\//, "src/").replace(/ at offset \d+/, "");

/** Remembers what the runtime answers to one question, also when it answers with an error. */
export async function see(name: string, ask: () => unknown): Promise<void> {
  if (name in seen) throw new Error(`two questions have the name ${name}`);
  try {
    seen[name] = plain(await ask());
  } catch (error: any) {
    seen[name] = { error: withoutPlaces(`${error?.name}: ${error?.message}`) };
  }
}

/** Compares all answers of this file with those of the real runtime, in answers.json. */
export function compareAnswers(file: keyof typeof answers): void {
  afterAll(() => {
    // The real runtime prints new answers here, when a question is new.
    console.log(`ANSWERS${JSON.stringify({ [file]: seen })}`);
    expect(seen).toEqual(answers[file]);
  });
}
