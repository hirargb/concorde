import { ProjectError } from "#shared/errors";

import type { TestFile } from "./testFiles.ts";

/** One part of the test files, for one of several machines. The first index is 1. */
export interface Shard {
  readonly index: number;
  readonly count: number;
}

export function parseShard(text: string): Shard {
  const [, index, count] = /^(\d+)\/(\d+)$/.exec(text) ?? [];
  const shard = { index: Number(index), count: Number(count) };
  if (shard.index >= 1 && shard.index <= shard.count) return shard;
  throw new ProjectError(`--shard needs a part and a count, such as 2/3, and not "${text}"`);
}

/**
 * Gives each file to the part that has the least text so far. All machines must divide in the same
 * way, so this uses only the files, and never the times that one machine remembers.
 */
export function selectShard<File extends Pick<TestFile, "name" | "size">>(
  files: readonly File[],
  { index, count }: Shard,
): File[] {
  const parts = Array.from({ length: count }, () => ({ files: [] as File[], size: 0 }));
  const bySize = files.toSorted((a, b) => b.size - a.size || (a.name < b.name ? -1 : 1));
  for (const file of bySize) {
    const smallest = parts.reduce((a, b) => (b.size < a.size ? b : a));
    smallest.files.push(file);
    smallest.size += file.size;
  }
  return (parts[index - 1]?.files ?? []).sort((a, b) => (a.name < b.name ? -1 : 1));
}
