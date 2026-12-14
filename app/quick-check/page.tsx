import { redirect } from "next/navigation";

/**
 * Employee Integration Phase 4 (owner decision D4): the old static knowledge-check demo is retired.
 * /quick-check, which the "Knowledge Checks" navigation still links to, sends employees to Today, where
 * their real assigned knowledge check (/quick-check/[missionId]) is.
 */
export default function QuickCheckIndexPage(): never {
  redirect("/today");
}
