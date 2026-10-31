# Fin voice: causes, changes and measured results

Measured 31 October 2026 against the dev environment, with the real server, model and Polly voices.
The network was simulated in the test tool (`lib/fin-voice/scripts/voice-harness.ts`): a round-trip delay before the
first byte, the response released at the profile's bandwidth, and, in the unstable profiles, responses
cut part-way or an 8-second outage. Playback was simulated by waiting for each clip's real length,
read from its MP3 frames. **No physical phone was used.** The phone-side code was tested with unit
tests and a simulated player (`artifacts/pulsepay-mobile/lib/__tests__/finVoiceSpeaking.test.ts`).

## Causes found

| Symptom | Cause |
| --- | --- |
| "Check your connection" when the internet worked | CloudFront cuts a request with no response after 60 s, while Fin could take up to 105 s, so the customer got CloudFront's error page. The app labelled every failure that was not an HTTP error as a connection problem, never retried, and had no way to tell slow from offline. |
| Several seconds before Fin spoke | The app waited for the whole answer, then asked for the first audio part. The server buffered each clip completely before sending it (1.5–5.7 s per request in production logs). |
| Long pauses at full stops | After a short first part, the rest was requested as clips of up to 600 characters. Each took longer to make and download than the previous clip took to play. Every clip also started a new player with a 500 ms status interval, which is when the "finished" signal arrives. |
| Male voice switching to female | When any clip failed, the rest of the answer was read by the phone's own voice (usually female). Clip requests did not retry after an expired login token, and production logs show such 401s. A failed read of the voice setting also fell back to "female". |
| Beep on and off in Live | Android's speech recogniser beeps every time it starts and stops, which happened on every turn and every quiet restart. |

## What changed

- **Streamed answers.** `POST /api/ai/money-chat` with `stream: true` sends each sentence as soon as it is written and has passed the reply checks (traceable figures, no false "done"). It also sends a ping every 8 s, so CloudFront and the phone never see an idle connection. Non-streamed requests (older app builds) are now answered within 55 s, before CloudFront's limit.
- **Resume, don't repeat.** Every attempt carries a request id. A retry after a dropped connection re-attaches to the same answer, so the question is not asked twice or written into the conversation twice.
- **Honest network errors.** Before showing an error, the app checks `/api/health`. If PulsePay answers, the request is retried quietly. If not, the app says it is offline, waits up to 45 s for the connection to return, then answers.
- **One voice.** The voice is fixed when an answer starts. A failed clip is retried with backoff for up to 25 s. If it still fails, Fin stops speaking, and the text stays on screen. The phone's voice is never used for part of an answer, and a clip in any other voice is refused.
- **Speech that keeps up.** The first clip is the first sentence. Later clips are fetched in order while the previous one plays, and the next player is loaded before the current one ends. On a slow link, later clips are smaller and fetched at 16 kHz instead of 24 kHz: the same voice, about two-thirds the bytes. The server passes audio through as Polly makes it.
- **No beeps in Live on Android 13+.** The app uses continuous recognition, which reads the microphone silently, and ends each turn itself.
- **Voice on the web app.** It is new: the browser's speech recognition listens, and the same pipeline speaks in Fin's server voice. Mic access is allowed for this origin only.

## Measured: old pipeline compared with new, same question, same network

The question was the two-debt payoff question, in the male voice.

| Network | First audio, old | First audio, new | Longest pause between clips, old | Longest pause, new |
| --- | --- | --- | --- | --- |
| 4G (8 Mbit/s, 70 ms) | 3.4 s | 2.2 s | 3.6 s | 0.7 s |
| 3G (1 Mbit/s, 250 ms) | 4.0 s | 2.9 s | 3.6 s | 0 s |
| 2G EDGE (120 kbit/s, 650 ms) | 5.2 s | 3.5 s | 12.2 s | 1.7 s |

The old pipeline's pauses also add about 150 ms per boundary for the new player and status interval, which the simulation includes.

## Measured: new pipeline across profiles

All answers in this table were spoken fully, with no clip in the wrong voice.

| Profile | Answers | Words start (p50) | First audio (p50 / p90) | Pause between clips (p50 / p90 / max) | Retries |
| --- | --- | --- | --- | --- | --- |
| 4G | 3 | 2.2 s | 2.8 / 5.9 s | 0 / 0.8 / 0.8 s | 0 |
| 3G | 3 | 1.9 s | 2.5 / 3.7 s | 0 / 0.7 / 0.7 s | 0 |
| 2G EDGE | 3 | 2.4 s | 4.6 / 7.8 s | 0 / 3.8 / 3.8 s | 0 |
| Unstable 3G (25% of responses cut) | 3 | 1.8 s | 3.1 / 4.1 s | 0 / 0.8 / 0.8 s | 1 |
| 4G with an 8 s outage | 3 | 1.8 s | 13.3 / 16.1 s | 0 / 0.8 / 0.8 s | 15 |
| Long conversation, 12 answers on 3G | 12 | 2.4 s | 3.9 / 5.4 s | 0 / 0.6 / 2.7 s | 0 |

- **Interruption** (stopped 6 s into an answer): playback stopped after the clip that was playing, and no further clips were requested. The server still stored the turn exactly once.
- **Duplicates:** across all runs, the conversation had no repeated questions from retries.
- **Voice:** every clip in every run came back in the requested voice (`X-Fin-Voice` checked).

**Sample sizes.** Three answers per profile is small; read these as indications, not percentiles you can rely on.

## Still open

- **Real phones.** Gaps and first audio include simulated playback. Real Android and iPhone timing, including Polly's own silence at the start and end of each clip, has not been measured on a handset.
- **Audio still waits for each clip to download.** The server streams audio but the phone saves each clip before playing it. Playing while downloading would save about 1 s more per first clip. It needs a different player source and device testing.
- **2G pauses.** On 2G EDGE one pause of up to 3.8 s still occurred, and first audio p90 was 7.8 s.
- **Model latency.** About 2 s of the time before words start is the account reads plus the model's first sentence.
- **Older Android.** Below Android 13, the recogniser still beeps.
- **Outages over 25 s.** An outage longer than that during an answer stops the voice; the text still arrives.
