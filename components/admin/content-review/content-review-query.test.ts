import { describe, expect, it } from "@jest/globals";
import { parseContentReviewQuery } from "./content-review-query";

describe("parseContentReviewQuery", () => {
  it("defaults to the review view on the first page", () => {
    expect(parseContentReviewQuery({})).toEqual({ kind: "ok", view: "review", cursor: null });
  });

  it.each(["review", "in_progress", "decided", "failed"])("accepts the %s view", (view) => {
    expect(parseContentReviewQuery({ view })).toEqual({ kind: "ok", view, cursor: null });
  });

  it("passes a cursor through unchanged for the service to validate", () => {
    expect(parseContentReviewQuery({ view: "decided", cursor: "eyJ2IjoxfQ" })).toEqual({ kind: "ok", view: "decided", cursor: "eyJ2IjoxfQ" });
  });

  it.each([["unknown"], ["Review"], [""], ["toString"], ["__proto__"]])("refuses the view %p", (view) => {
    expect(parseContentReviewQuery({ view })).toEqual({ kind: "invalid_view" });
  });

  it("refuses a repeated view or cursor", () => {
    expect(parseContentReviewQuery({ view: ["review", "decided"] })).toEqual({ kind: "invalid_view" });
    expect(parseContentReviewQuery({ view: "failed", cursor: ["a", "b"] })).toEqual({ kind: "invalid_cursor", view: "failed" });
    expect(parseContentReviewQuery({ cursor: "" })).toEqual({ kind: "invalid_cursor", view: "review" });
  });

  it("ignores every other parameter, including a company id", () => {
    expect(parseContentReviewQuery({ view: "in_progress", company_id: "d3200000-0000-4000-8000-0000000000b2", limit: "50", status: "FAILED" }))
      .toEqual({ kind: "ok", view: "in_progress", cursor: null });
  });
});
