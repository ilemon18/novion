import { it, expect } from "vitest";
import { bodyTerm } from "./search-preview";

it("ignores search filters and terms found only in the title", () => {
  expect(bodyTerm("title:项目 path:预算 会议 费用", "项目预算及费用")).toBe("费用");
  expect(bodyTerm("title:项目", "项目预算")).toBe("");
  expect(bodyTerm("meeting", "")).toBe("");
});

it("locates the first body match including quoted phrases", () => {
  expect(bodyTerm('later "two words"', "Two Words appear later")).toBe("two words");
});
