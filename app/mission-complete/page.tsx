import { redirect } from "next/navigation";

/**
 * Employee Integration Phase 6 (owner decision D5): the old static completion demo is retired. Completion
 * is confirmed in place on each activity page, so /mission-complete sends employees to Today.
 */
export default function MissionCompletePage(): never {
  redirect("/today");
}
