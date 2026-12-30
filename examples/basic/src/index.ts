import { type Item, total } from "./cart";

export const receipt = (items: Item[]) =>
  [...items.map(({ name, count }) => `${count} x ${name}`), `Total ${total(items) / 100}`].join("\n");
