import { expect, it } from "vitest";
import { receipt } from "../src/index";

it("lists the items and the total", () => {
  expect(receipt([{ name: "pen", cents: 150, count: 2 }])).toBe("2 x pen\nTotal 3");
});
