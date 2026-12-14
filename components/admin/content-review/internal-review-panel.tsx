import { EyeOff } from "lucide-react";
import type { AiPackageContentEntry, AiPackageView } from "@/services/ai/ai-package-read.service";
import type { PackageContentType } from "@/services/ai/package-review-eligibility";
import { readAnalysis, readKeyRules, readLearningObjectives, readSummary } from "@/components/admin/content-review/content-shapes";
import {
  ContentItem,
  ContentTypeSection,
  LabelledList,
  ListBody,
  SourceReferenceList,
  TextBlock,
  UnrecognisedContent,
  dataOf,
  itemCount,
} from "@/components/admin/content-review/content-blocks";
import { GroundingInformation } from "@/components/admin/content-review/grounding-information";

/**
 * Phase 10 Stage R10.3-2C.2: the internal part of a package (AI summary, analysis, learning objectives,
 * key rules, grounding). These are the administrator's quality information and are never employee
 * training content; the panel is labelled and styled apart from the employee section.
 */

type Content = Readonly<Partial<Record<PackageContentType, AiPackageContentEntry>>>;

function Summary({ entry }: { entry: AiPackageContentEntry | undefined }) {
  const result = readSummary(dataOf(entry));
  return (
    <ContentTypeSection type="summary" entry={entry}>
      {result.kind === "unrecognised" ? <UnrecognisedContent scope="content" /> : (
        <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
          <TextBlock>{result.value.shortSummary}</TextBlock>
          <LabelledList label="Key takeaways" items={result.value.keyTakeaways} />
          <LabelledList label="Important warnings" items={result.value.importantWarnings} />
        </div>
      )}
    </ContentTypeSection>
  );
}

function Analysis({ entry }: { entry: AiPackageContentEntry | undefined }) {
  const result = readAnalysis(dataOf(entry));
  return (
    <ContentTypeSection type="analysis" entry={entry}>
      {result.kind === "unrecognised" ? <UnrecognisedContent scope="content" /> : (
        <ContentItem title={result.value.title ?? "Policy analysis"}>
          <TextBlock>{result.value.summary}</TextBlock>
          <LabelledList label="Topics" items={result.value.topics} />
          <LabelledList label="Learning objectives" items={result.value.learningObjectives} />
          <LabelledList label="Key rules" items={result.value.keyRules} />
          <LabelledList label="Risk areas" items={result.value.riskAreas} />
          <LabelledList label="Important warnings" items={result.value.importantWarnings} />
          <LabelledList label="Policy sections" items={result.value.sections} />
          <LabelledList label="Ambiguities in the policy" items={result.value.ambiguities} />
        </ContentItem>
      )}
    </ContentTypeSection>
  );
}

function LearningObjectives({ entry }: { entry: AiPackageContentEntry | undefined }) {
  const result = readLearningObjectives(dataOf(entry));
  return (
    <ContentTypeSection type="learning_objectives" entry={entry} count={itemCount(result)} itemWord="objective">
      <ListBody result={result} itemWord="objective" render={(objective) => (
        <p className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 break-words">{objective}</p>
      )} />
    </ContentTypeSection>
  );
}

function KeyRules({ entry }: { entry: AiPackageContentEntry | undefined }) {
  const result = readKeyRules(dataOf(entry));
  return (
    <ContentTypeSection type="key_rules" entry={entry} count={itemCount(result)} itemWord="rule">
      <ListBody result={result} itemWord="rule" render={(rule, index) => (
        <ContentItem title={`${index + 1}. ${rule.rule}`} meta={rule.category}>
          <SourceReferenceList references={rule.sourceReference ? [rule.sourceReference] : []} label="Source reference" />
          {rule.sourceReference ? null : <p className="text-sm text-slate-500">No source reference was recorded for this rule.</p>}
        </ContentItem>
      )} />
    </ContentTypeSection>
  );
}

export function InternalReviewPanel({ content, grounding, acknowledgementRequired }: {
  content: Content;
  grounding: AiPackageView["grounding"];
  acknowledgementRequired: boolean;
}) {
  return (
    <section aria-labelledby="internal-review" className="overflow-hidden rounded-3xl border-2 border-dashed border-slate-300 bg-slate-100/70">
      <div className="flex items-start gap-3 bg-[#102a43] px-5 py-4 text-white sm:px-6">
        <EyeOff aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-[#9bdc28]" />
        <div>
          <h3 id="internal-review" className="text-xl font-semibold">Internal Review Only — Never Shown to Employees</h3>
          <p className="mt-1 text-sm text-slate-300">
            AI-generated assessments of the policy and of this package, for administrator quality checks. They are not verified facts and are not training content.
          </p>
        </div>
      </div>
      <div className="space-y-4 p-4 sm:p-5">
        <Summary entry={content.summary} />
        <Analysis entry={content.analysis} />
        <LearningObjectives entry={content.learning_objectives} />
        <KeyRules entry={content.key_rules} />
        <GroundingInformation grounding={grounding} entry={content.grounding} acknowledgementRequired={acknowledgementRequired} />
      </div>
    </section>
  );
}
