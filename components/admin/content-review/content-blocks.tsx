import type { ReactNode } from "react";
import { AlertTriangle, Quote } from "lucide-react";
import type { AiPackageContentEntry } from "@/services/ai/ai-package-read.service";
import type { PackageContentType } from "@/services/ai/package-review-eligibility";
import type { ItemResult, ListResult, SourceReferenceView } from "@/components/admin/content-review/content-shapes";
import { CONTENT_TYPE_LABELS, PROVENANCE_LABELS, contentStatusLabel } from "@/components/admin/content-review/package-detail-labels";

/**
 * Phase 10 Stage R10.3-2C.2: shared, server-renderable building blocks of the package detail page.
 * Every value is rendered as React text (escaped); nothing is ever rendered as HTML.
 */

/** Multi-line AI text, kept as text with its line breaks. */
export function TextBlock({ children, className = "" }: { children: string; className?: string }) {
  return <p className={`whitespace-pre-line break-words text-sm leading-6 text-slate-700 ${className}`}>{children}</p>;
}

export function LabelledList({ label, items }: { label: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6 text-slate-700">
        {items.map((item, index) => <li key={index} className="break-words">{item}</li>)}
      </ul>
    </div>
  );
}

export function SourceReferenceList({ references, label = "Source references" }: { references: readonly SourceReferenceView[]; label?: string }) {
  if (references.length === 0) return null;
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <ul className="mt-1 space-y-2">
        {references.map((reference, index) => (
          <li key={index} className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">
            <p className="font-medium text-slate-800">
              {[reference.section, reference.page !== null ? `Page ${reference.page}` : null].filter(Boolean).join(" · ") || "Unlabelled reference"}
            </p>
            {reference.excerpt ? (
              <blockquote className="mt-1 flex gap-2 border-l-2 border-slate-300 pl-2 italic text-slate-600">
                <Quote aria-hidden="true" className="mt-1 h-3 w-3 shrink-0" />
                <span className="whitespace-pre-line break-words">{reference.excerpt}</span>
              </blockquote>
            ) : null}
            {reference.reference ? <p className="mt-1 break-words text-xs text-slate-500">{reference.reference}</p> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export const UNRECOGNISED_MESSAGES = Object.freeze({
  content: {
    title: "This content could not be displayed",
    detail: "Its structure was not recognised, so it is not shown and must not be treated as valid training material.",
  },
  item: {
    title: "This item could not be displayed",
    detail: "Its structure was not recognised, so it is not shown and must not be treated as valid training material.",
  },
});

/**
 * Content (a whole type, or one item of a list) whose structure was not recognised. R10.3-2C.2.1: a
 * fixed structural-error message only; it receives no data, so no raw JSON, id, path, hash, metadata
 * or markup from the malformed value can ever be rendered.
 */
export function UnrecognisedContent({ scope }: { scope: keyof typeof UNRECOGNISED_MESSAGES }) {
  const message = UNRECOGNISED_MESSAGES[scope];
  return (
    <div role="note" className="rounded-2xl border border-amber-200 bg-amber-50/60 p-3 text-sm text-amber-900">
      <p className="flex items-center gap-2 font-semibold">
        <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
        {message.title}
      </p>
      <p className="mt-1">{message.detail}</p>
    </div>
  );
}

/** One collapsed item of a content list. */
export function ContentItem({ title, meta, children }: { title: string; meta?: string | null; children: ReactNode }) {
  return (
    <details className="group rounded-2xl border border-slate-200 bg-white">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-3 text-sm font-semibold text-slate-900 hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700">
        <span className="min-w-0 break-words">{title}</span>
        <span className="flex items-center gap-2 text-xs font-medium text-slate-500">
          {meta ? <span>{meta}</span> : null}
          <span aria-hidden="true" className="transition group-open:rotate-90">›</span>
        </span>
      </summary>
      <div className="space-y-3 border-t border-slate-100 px-4 py-3">{children}</div>
    </details>
  );
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The frame of one content type: its heading, the server's row status and source link, and its body
 * only when exactly one copy is present. Missing and ambiguous types are explained, never guessed.
 */
export function ContentTypeSection({
  type,
  entry,
  count,
  itemWord = "item",
  children,
}: {
  type: PackageContentType;
  entry: AiPackageContentEntry | undefined;
  count?: number | null;
  itemWord?: string;
  children?: ReactNode;
}) {
  const heading = CONTENT_TYPE_LABELS[type];
  const headingId = `content-${type}`;
  return (
    <section aria-labelledby={headingId} className="rounded-3xl border border-slate-200 bg-slate-50/60 p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 id={headingId} className="text-base font-semibold text-slate-900">
          {heading}
          {entry?.state === "present" && typeof count === "number" ? <span className="ml-2 text-sm font-normal text-slate-500">({plural(count, itemWord)})</span> : null}
        </h4>
        {entry?.state === "present" ? (
          <p className="text-xs text-slate-500">
            {contentStatusLabel(entry.status)}
            {entry.provenance !== "matches_pin" ? <span className="ml-2 font-semibold text-amber-800">{PROVENANCE_LABELS[entry.provenance] ?? "Source record unknown"}</span> : null}
          </p>
        ) : null}
      </div>
      <div className="mt-3 space-y-2">
        {!entry || entry.state === "missing" ? (
          <p className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-3 text-sm text-slate-600">This content type is missing from the package.</p>
        ) : entry.state === "ambiguous" ? (
          <p className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            This content type appears {entry.copies.length} times in the package, so none of the copies is shown. A package must contain exactly one of each type.
          </p>
        ) : (
          children
        )}
      </div>
    </section>
  );
}

export function EmptyContent({ itemWord }: { itemWord: string }) {
  return <p className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-3 text-sm text-slate-600">This content contains no {itemWord}s.</p>;
}

/** The `data` of a present entry; undefined for a missing or ambiguous one (its frame explains why). */
export const dataOf = (entry: AiPackageContentEntry | undefined): unknown => (entry?.state === "present" ? entry.data : undefined);

/** How many entries a list type holds, or null when its data is not a list. */
export const itemCount = (result: ListResult<unknown>): number | null => (result.kind === "list" ? result.items.length : null);

/** A list type's body: each recognised item through `render`, each unrecognised one as plain text. */
export function ListBody<T>({ result, itemWord, render }: {
  result: ListResult<T>;
  itemWord: string;
  render: (value: T, index: number) => ReactNode;
}) {
  if (result.kind === "unrecognised") return <UnrecognisedContent scope="content" />;
  if (result.items.length === 0) return <EmptyContent itemWord={itemWord} />;
  return (
    <ol className="space-y-2">
      {result.items.map((item: ItemResult<T>, index) => (
        <li key={index}>{item.ok ? render(item.value, index) : <UnrecognisedContent scope="item" />}</li>
      ))}
    </ol>
  );
}
