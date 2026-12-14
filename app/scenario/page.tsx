import { redirect } from "next/navigation";

/**
 * Employee Integration Phase 5 (owner decision D4): the old static scenario demo, with its invented XP
 * banner and its demo mission-complete link, is retired. /scenario sends employees to Today,
 * where their real assigned scenario (/scenario/[missionId]) is.
 */
export default function ScenarioIndexPage(): never {
  redirect("/today");
}
