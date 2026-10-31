import { normaliseForCompare, splitSentences } from "./sentences";

/**
 * After the final reply arrives, what is still left to say.
 *
 * Normally the final reply is exactly the streamed sentences plus perhaps a closing one, and only
 * the sentences not yet streamed remain. Occasionally the server rewrites the reply after streaming
 * began (the reply check found a figure it could not trace, or the model failed part-way). Then the
 * final text does not begin with what was already said, and repeating it whole would sound broken,
 * so Fin says a short bridge and then the corrected reply.
 */
export function remainderToSpeak(
  spoken: readonly string[],
  final: { reply: string; sentences?: readonly string[] },
): { sentences: string[]; restated: boolean } {
  const finalSentences = final.sentences?.length ? [...final.sentences] : splitSentences(final.reply);
  if (!spoken.length) return { sentences: finalSentences, restated: false };
  const spokenKey = normaliseForCompare(spoken.join(" "));
  // Walk the final sentences until they cover what was spoken.
  let covered = "";
  for (let i = 0; i < finalSentences.length; i++) {
    covered = normaliseForCompare(`${covered} ${finalSentences[i]}`);
    if (covered === spokenKey) return { sentences: finalSentences.slice(i + 1), restated: false };
    if (!spokenKey.startsWith(covered)) break;
  }
  return { sentences: ["Let me put that more accurately.", ...finalSentences], restated: true };
}
