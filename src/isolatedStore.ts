export type IsolationScope = "suite" | "test";

/** Storage that undoes everything written after push() at the matching pop(). */
export interface IsolatedStore extends Disposable {
  push(scope: IsolationScope): void;
  pop(): void;
}
