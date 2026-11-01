export { SentenceSplitter, splitSentences, normaliseForCompare } from "./sentences";
export { speakable } from "./speakable";
export { NdjsonDecoder } from "./ndjson";
export {
  FinRequestError,
  backoffMs,
  finFailureMessage,
  isRetryable,
  kindForError,
  kindForStatus,
  type FailureKind,
} from "./network";
export { FIRST_MAX_CHARS, FIRST_MIN_CHARS, NEXT_MAX_CHARS, takeClip } from "./chunks";
export {
  askFin,
  newRequestId,
  type FinChatDeps,
  type FinChatHandlers,
  type FinChatOptions,
  type FinChatResult,
  type FinChatStatus,
  type StreamingResponse,
} from "./chatStream";
export {
  SpeechSession,
  type FinVoice,
  type SpeechDeps,
  type SpeechEvents,
  type SpeechOptions,
  type SpeechQuality,
  type SpeechResult,
  type SynthResult,
} from "./speechSession";
export { remainderToSpeak } from "./reconcile";
