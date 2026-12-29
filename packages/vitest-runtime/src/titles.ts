/** The functions of @vitest/utils that make titles, so the titles are the same as in vitest. */
export interface TitleFormat {
  format(template: string, ...values: unknown[]): string;
  objDisplay(value: unknown): string;
}

export const toTitle = (name: unknown): string =>
  typeof name === "function" ? name.name || "<anonymous>" : String(name);

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

const readPath = (source: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => {
    return isObject(value) ? Reflect.get(value, key) : undefined;
  }, source);

/** The title of one row of it.each: %s and the like, %# and %$ for the index, and $name. */
export function formatTitle(
  { format, objDisplay }: TitleFormat,
  template: string,
  values: readonly unknown[],
  index: number,
): string {
  const numbered = template
    .split("%%")
    .map((part) => part.replaceAll("%#", String(index)).replaceAll("%$", String(index + 1)))
    .join("%%");
  const [first] = values;
  const showAttributes = (text: string) =>
    text.replace(/\$([$\w.]+)/g, (attribute, key: string) => {
      const isIndex = /^\d+$/.test(key);
      if (!isObject(first) && !isIndex) return attribute;
      return objDisplay(isObject(first) ? readPath(first, key) : values[Number(key)]);
    });

  let used = 0;
  return numbered
    .split(/(%[sdifjoOc%])/)
    .map((part, position) => {
      const isPlaceholder = position % 2 === 1;
      if (!isPlaceholder) return showAttributes(part);
      if (part === "%%") return "%";
      if (used >= values.length) return part;
      const value = values[used++];
      return part === "%f" && Object.is(value, -0) ? "-0" : format(part, value);
    })
    .join("");
}

/** The rows of a table that is written as it.each`a | b ...`. */
export function parseTable(texts: readonly string[], values: readonly unknown[]): object[] {
  const header = texts.join("").trim().replaceAll(" ", "").split("\n")[0]?.split("|") ?? [];
  return Array.from({ length: Math.floor(values.length / header.length) }, (_, row) =>
    Object.fromEntries(header.map((name, column) => [name, values[row * header.length + column]])),
  );
}
