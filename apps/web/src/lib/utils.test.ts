import { describe, expect, it } from "vitest";
import { cn, numberOrZero } from "./utils";

describe("cn", () => {
  it("keeps the base colour next to an arbitrary font size", () => {
    expect(cn("text-base text-[1.0625rem]")).toBe("text-base text-[1.0625rem]");
  });
  it("still merges conflicting colours and sizes", () => {
    expect(cn("text-ink", "text-base")).toBe("text-base");
    expect(cn("text-sm", "text-[2rem]")).toBe("text-[2rem]");
  });
});

describe("numberOrZero (R12.3)", () => {
  it("reads a blank box as 0", () => {
    expect(numberOrZero("")).toBe(0);
    expect(numberOrZero("   ")).toBe(0);
  });
  it("reads numbers, with a comma as the decimal point", () => {
    expect(numberOrZero("12")).toBe(12);
    expect(numberOrZero(" 2,5 ")).toBe(2.5);
  });
  it("is NaN for text that isn't a number", () => {
    expect(numberOrZero("abc")).toBeNaN();
  });
});
