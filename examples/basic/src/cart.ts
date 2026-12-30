export type Item = { name: string; cents: number; count: number };

export const total = (items: Item[]) =>
  items.reduce((sum, { cents, count }) => sum + cents * count, 0);
