// Soniox realtime (stt-rt-*) through LiteLLM's OpenAI-compatible /v1/realtime websocket.
// LiteLLM adds `speaker` and `language` to each transcription delta, and a `segments`
// array (one per speaker/language run) to each completed event. Diarization, language
// identification, context and translation come from the deployment's litellm_params:
// the client can only set the language hint, audio format and turn detection.

export const REALTIME_SAMPLE_RATE = 24_000;

export const isRealtimeModel = (model: string): boolean => model.startsWith('stt-rt-');

export interface TranscriptSegment {
  itemId: string;
  text: string;
  speaker?: string;
  language?: string;
  final: boolean;
}

export type RealtimeEvent =
  | { type: 'conversation.item.input_audio_transcription.delta'; item_id: string; delta: string; speaker?: string; language?: string }
  | {
      type: 'conversation.item.input_audio_transcription.completed';
      item_id: string;
      transcript: string;
      segments?: { text: string; speaker?: string; language?: string }[];
    }
  | { type: 'error'; error?: { message?: string } }
  | { type: string };

const sameLabels = (a: TranscriptSegment, speaker?: string, language?: string) =>
  a.speaker === speaker && a.language === language;

// Folds one server event into the transcript. Deltas extend the last live segment of
// their item while speaker/language stay the same; a completed event replaces the
// item's live segments with the final ones.
export const applyRealtimeEvent = (segments: TranscriptSegment[], event: RealtimeEvent): TranscriptSegment[] => {
  if (event.type === 'conversation.item.input_audio_transcription.delta' && 'delta' in event) {
    const last = segments.at(-1);
    if (last && !last.final && last.itemId === event.item_id && sameLabels(last, event.speaker, event.language)) {
      return [...segments.slice(0, -1), { ...last, text: last.text + event.delta }];
    }
    return [...segments, { itemId: event.item_id, text: event.delta, speaker: event.speaker, language: event.language, final: false }];
  }
  if (event.type === 'conversation.item.input_audio_transcription.completed' && 'transcript' in event) {
    const finals = (event.segments?.length ? event.segments : [{ text: event.transcript }])
      .filter(s => s.text.trim())
      .map(s => ({ ...s, itemId: event.item_id, final: true }));
    const index = segments.findIndex(s => s.itemId === event.item_id);
    const rest = segments.filter(s => s.itemId !== event.item_id);
    const at = index === -1 ? rest.length : index;
    return [...rest.slice(0, at), ...finals, ...rest.slice(at)];
  }
  return segments;
};

// Linear resampling. ponytail: per-chunk, so chunk edges are not interpolated; fine for speech.
export const resample = (input: Float32Array, fromRate: number, toRate: number): Float32Array => {
  if (fromRate === toRate) return input;
  const output = new Float32Array(Math.floor((input.length * toRate) / fromRate));
  const ratio = fromRate / toRate;
  for (let i = 0; i < output.length; i++) {
    const pos = i * ratio;
    const j = Math.floor(pos);
    const next = input[Math.min(j + 1, input.length - 1)];
    output[i] = input[j] + (next - input[j]) * (pos - j);
  }
  return output;
};

export const floatToPcm16Base64 = (samples: Float32Array): string => {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

export const sessionUpdate = (model: string, language: string) => ({
  type: 'transcription_session.update',
  session: {
    input_audio_format: 'pcm16',
    input_audio_transcription: { model, ...(language ? { language } : {}) },
    turn_detection: { type: 'server_vad' },
  },
});

export const appendAudio = (samples: Float32Array) => ({
  type: 'input_audio_buffer.append',
  audio: floatToPcm16Base64(samples),
});
