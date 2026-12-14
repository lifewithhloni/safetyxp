import {
  CONTENT_REVIEW_DEFAULT_VIEW,
  CONTENT_REVIEW_VIEWS,
  type ContentReviewView,
} from "@/components/admin/content-review/content-review-labels";

/**
 * Phase 10 Stage R10.3-2C.1: reads the /admin/content-studio search parameters.
 *
 * Only `view` and `cursor` are read. Every other parameter (for example a company id) is ignored and
 * never reaches a service: the company always comes from the verified profile. A repeated or unknown
 * view is "invalid_view"; a repeated cursor is "invalid_cursor". The cursor's own validity is decided
 * by the list service, which decodes it strictly before any query is built.
 */

export type ContentReviewSearchParams = Readonly<Record<string, string | string[] | undefined>>;

export type ContentReviewQuery =
  | Readonly<{ kind: "ok"; view: ContentReviewView; cursor: string | null }>
  | Readonly<{ kind: "invalid_view" }>
  | Readonly<{ kind: "invalid_cursor"; view: ContentReviewView }>;

function isContentReviewView(value: string): value is ContentReviewView {
  return (CONTENT_REVIEW_VIEWS as readonly string[]).includes(value);
}

export function parseContentReviewQuery(params: ContentReviewSearchParams): ContentReviewQuery {
  const rawView = params.view;
  let view: ContentReviewView = CONTENT_REVIEW_DEFAULT_VIEW;
  if (rawView !== undefined) {
    if (typeof rawView !== "string" || !isContentReviewView(rawView)) return { kind: "invalid_view" };
    view = rawView;
  }
  const rawCursor = params.cursor;
  if (rawCursor === undefined) return { kind: "ok", view, cursor: null };
  if (typeof rawCursor !== "string" || rawCursor.length === 0) return { kind: "invalid_cursor", view };
  return { kind: "ok", view, cursor: rawCursor };
}
