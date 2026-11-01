import { KbDocuments, KbTraining } from "./SupportAiCentre";

/*
 * What the support assistant knows: the documents it reads and the curated answers it gives, with
 * a preview of which answer a question would get. Kept apart from the support desk, because
 * writing and checking answers is content work, not working the queue.
 */
export function KnowledgeBase() {
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-bold text-foreground">Knowledge base</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          The documents and answers the assistant uses with customers. Test a question before you publish a change.
        </p>
      </div>
      <KbDocuments />
      <KbTraining />
    </div>
  );
}
