"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchAssignmentOptions,
  submitBulkAssignment,
  type AssignmentOptions,
  type BulkAssignmentMode,
  type BulkAssignmentOutcome,
} from "@/components/admin/campaign-bulk-assignment-request";

/**
 * Phase 10 Stage R10.3-2D.5: the "Assign a group" card of the campaign page: all active employees, or
 * the active employees of selected departments. The counts come from the server; the server resolves
 * the employees when the request is sent, and the database re-checks every one. Deactivated employees
 * are never counted or assigned. The selected-employee list below it is unchanged.
 */

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export type CampaignBulkAssignmentViewProps = Readonly<{
  options: AssignmentOptions | null;
  loadError: string;
  mode: BulkAssignmentMode;
  selectedDepartmentIds: string[];
  confirming: boolean;
  saving: boolean;
  outcome: BulkAssignmentOutcome | null;
  onModeChange: (mode: BulkAssignmentMode) => void;
  onDepartmentToggle: (id: string, checked: boolean) => void;
  onStart: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  onRetry: () => void;
}>;

/** Stateless: renders one state of the card. */
export function CampaignBulkAssignmentView(props: CampaignBulkAssignmentViewProps) {
  const { options, loadError, mode, selectedDepartmentIds, confirming, saving, outcome } = props;
  const departments = options?.departments ?? [];
  const selected = departments.filter((d) => selectedDepartmentIds.includes(d.id));
  const target = mode === "all_active"
    ? options?.unassignedActiveEmployeeCount ?? 0
    : selected.reduce((sum, d) => sum + d.unassignedActiveEmployeeCount, 0);
  const canStart = !!options?.assignable && !saving && !confirming && (mode === "all_active" ? (options?.activeEmployeeCount ?? 0) > 0 : selected.length > 0);

  return (
    <section aria-labelledby="bulk-assignment-heading" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <h3 id="bulk-assignment-heading" className="font-semibold text-slate-950">Assign a group</h3>
      <p className="mt-1 text-sm text-slate-600">
        Assign all active employees at once, or the active employees of selected departments. Deactivated employees are always excluded. To pick individual employees, use the list below.
      </p>

      {loadError ? (
        <div className="mt-4 space-y-2">
          <p role="alert" className="text-sm text-rose-800">{loadError}</p>
          <button type="button" onClick={props.onRetry} className="min-h-10 rounded-lg border border-rose-300 bg-white px-4 text-sm font-semibold text-rose-800 hover:bg-rose-100">Retry</button>
        </div>
      ) : !options ? (
        <p role="status" className="mt-4 text-sm text-slate-600">Loading employee counts…</p>
      ) : !options.assignable ? (
        <p className="mt-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">This campaign no longer accepts new employees.</p>
      ) : (
        <div className="mt-4 space-y-4">
          <fieldset disabled={saving || confirming} className="space-y-2">
            <legend className="mb-1 text-sm font-semibold text-slate-800">Assignment method</legend>
            <label className="flex items-start gap-3 text-sm">
              <input type="radio" name="bulk-assignment-mode" checked={mode === "all_active"} onChange={() => props.onModeChange("all_active")} className="mt-1 accent-[#0b3d91]" />
              <span>
                <span className="block font-medium text-slate-900">All active employees</span>
                <span className="block text-slate-600">{plural(options.activeEmployeeCount, "active employee")}, {options.unassignedActiveEmployeeCount} not yet assigned</span>
              </span>
            </label>
            <label className="flex items-start gap-3 text-sm">
              <input type="radio" name="bulk-assignment-mode" checked={mode === "departments"} onChange={() => props.onModeChange("departments")} className="mt-1 accent-[#0b3d91]" />
              <span>
                <span className="block font-medium text-slate-900">Selected departments</span>
                <span className="block text-slate-600">{departments.length === 0 ? "Your company has no departments yet." : `${plural(departments.length, "department")} available`}</span>
              </span>
            </label>
          </fieldset>

          {options.activeEmployeeCount === 0 ? (
            <p className="text-sm text-slate-700">Your company has no active employees to assign.</p>
          ) : null}

          {mode === "departments" && departments.length > 0 ? (
            <fieldset disabled={saving || confirming} className="space-y-2">
              <legend className="mb-1 text-sm font-semibold text-slate-800">Departments</legend>
              <ul className="grid gap-2 sm:grid-cols-2">
                {departments.map((department) => (
                  <li key={department.id}>
                    <label className="flex min-h-12 items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm">
                      <input
                        type="checkbox"
                        checked={selectedDepartmentIds.includes(department.id)}
                        onChange={(event) => props.onDepartmentToggle(department.id, event.target.checked)}
                        className="size-4 accent-[#0b3d91]"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium text-slate-900">{department.name}</span>
                        <span className="block text-slate-600">
                          {department.activeEmployeeCount === 0
                            ? "No active employees"
                            : `${plural(department.activeEmployeeCount, "active employee")}, ${department.unassignedActiveEmployeeCount} not yet assigned`}
                        </span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          ) : null}

          {confirming ? (
            <div role="group" aria-label="Confirm group assignment" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <p className="font-semibold">
                {mode === "all_active"
                  ? `Assign this campaign to all active employees (${target} not yet assigned)?`
                  : `Assign this campaign to the active employees of ${plural(selected.length, "department")} (${target} not yet assigned)?`}
              </p>
              <p className="mt-1">
                {options.campaignStatus === "published"
                  ? "The campaign is published: each newly assigned employee sees it immediately and receives their missions."
                  : "The campaign is a draft: employees will see it only once it is published."}{" "}
                Employees who are already assigned are not assigned twice.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" disabled={saving} onClick={props.onConfirm} className="inline-flex min-h-10 items-center rounded-xl bg-[#0b3d91] px-4 text-sm font-semibold text-white hover:bg-blue-900 disabled:cursor-not-allowed disabled:opacity-60">
                  {saving ? "Assigning…" : "Assign"}
                </button>
                <button type="button" disabled={saving} onClick={props.onCancel} className="inline-flex min-h-10 items-center rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60">Cancel</button>
              </div>
            </div>
          ) : (
            <button type="button" disabled={!canStart} onClick={props.onStart} className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#0b3d91] px-5 text-sm font-semibold text-white hover:bg-blue-900 disabled:cursor-not-allowed disabled:opacity-60">
              {mode === "all_active" ? "Assign all active employees…" : "Assign selected departments…"}
            </button>
          )}
        </div>
      )}

      {saving ? <p role="status" className="mt-3 text-sm text-slate-600">Assigning employees…</p> : null}
      {outcome ? (
        <p role={outcome.tone === "error" ? "alert" : "status"} className={`mt-3 text-sm ${outcome.tone === "error" ? "text-rose-700" : outcome.tone === "warning" ? "text-amber-800" : "text-emerald-800"}`}>
          {outcome.message}
        </p>
      ) : null}
    </section>
  );
}

/** Stateful: loads the counts, asks for confirmation, sends one request at a time, then reloads. */
export function CampaignBulkAssignment({ campaignId, onAssigned }: { campaignId: string; onAssigned: () => void }) {
  const [options, setOptions] = useState<AssignmentOptions | null>(null);
  const [loadError, setLoadError] = useState("");
  const [mode, setMode] = useState<BulkAssignmentMode>("all_active");
  const [selectedDepartmentIds, setSelectedDepartmentIds] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<BulkAssignmentOutcome | null>(null);
  const pendingRef = useRef(false);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      setOptions(await fetchAssignmentOptions(campaignId, fetch));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Assignment options could not be loaded. Please try again.");
    }
  }, [campaignId]);

  useEffect(() => {
    let active = true;
    void fetchAssignmentOptions(campaignId, fetch)
      .then((next) => { if (active) setOptions(next); })
      .catch((error: unknown) => { if (active) setLoadError(error instanceof Error ? error.message : "Assignment options could not be loaded. Please try again."); });
    return () => { active = false; };
  }, [campaignId]);

  return (
    <CampaignBulkAssignmentView
      options={options}
      loadError={loadError}
      mode={mode}
      selectedDepartmentIds={selectedDepartmentIds}
      confirming={confirming}
      saving={saving}
      outcome={outcome}
      onModeChange={(next) => { setMode(next); setOutcome(null); }}
      onDepartmentToggle={(id, checked) => setSelectedDepartmentIds((current) =>
        checked ? (current.includes(id) ? current : [...current, id]) : current.filter((value) => value !== id))}
      onStart={() => { setOutcome(null); setConfirming(true); }}
      onCancel={() => setConfirming(false)}
      onRetry={() => void load()}
      onConfirm={() => {
        void (async () => {
          setSaving(true);
          const result = await submitBulkAssignment({ campaignId, mode, departmentIds: selectedDepartmentIds, fetcher: fetch, pendingRef });
          setSaving(false);
          if (!result) return;
          setConfirming(false);
          setOutcome(result);
          if (result.refresh) {
            setSelectedDepartmentIds([]);
            onAssigned();
            await load();
          }
        })();
      }}
    />
  );
}
