import { expect, it } from "vitest";
import { total } from "../src/cart";

it("counts each item as often as it is in the cart", () => {
  expect(total([{ name: "pen", cents: 150, count: 2 }])).toBe(300);
});

it("is zero for an empty cart", () => {
  expect(total([])).toBe(0);
});
