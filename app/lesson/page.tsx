import { redirect } from "next/navigation";

/**
 * Employee Integration Phase 3 (owner decision D2): the old static lesson demo is retired. /lesson,
 * which the "My Learning" navigation still links to, sends employees to Today, where their real
 * assigned lesson (/lesson/[missionId]) is.
 */
export default function LessonIndexPage(): never {
  redirect("/today");
}
