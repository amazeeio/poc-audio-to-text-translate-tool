import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRealtimeEvent, floatToPcm16Base64, resample, type TranscriptSegment } from './realtime.ts';

const delta = (item_id: string, d: string, speaker?: string, language?: string) => ({
  type: 'conversation.item.input_audio_transcription.delta',
  item_id,
  delta: d,
  speaker,
  language,
});

test('deltas merge while labels match and split when the speaker changes', () => {
  let s: TranscriptSegment[] = [];
  for (const e of [delta('a', 'Hel', '1', 'en'), delta('a', 'lo', '1', 'en'), delta('a', ' Hola', '2', 'es')]) {
    s = applyRealtimeEvent(s, e);
  }
  assert.deepEqual(s, [
    { itemId: 'a', text: 'Hello', speaker: '1', language: 'en', final: false },
    { itemId: 'a', text: ' Hola', speaker: '2', language: 'es', final: false },
  ]);
});

test('completed replaces live segments in place with labelled final segments', () => {
  let s = applyRealtimeEvent([], delta('a', 'Hi', '1', 'en'));
  s = applyRealtimeEvent(s, delta('b', 'next', '1', 'en'));
  s = applyRealtimeEvent(s, {
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'a',
    transcript: 'Hi there. Hola.',
    segments: [
      { speaker: '1', language: 'en', text: 'Hi there.' },
      { speaker: '2', language: 'es', text: 'Hola.' },
    ],
  });
  assert.deepEqual(s.map(x => [x.itemId, x.text, x.speaker, x.language, x.final]), [
    ['a', 'Hi there.', '1', 'en', true],
    ['a', 'Hola.', '2', 'es', true],
    ['b', 'next', '1', 'en', false],
  ]);
});

test('completed without segments falls back to the transcript; unknown events are ignored', () => {
  let s = applyRealtimeEvent([], { type: 'conversation.item.input_audio_transcription.completed', item_id: 'x', transcript: 'plain' });
  s = applyRealtimeEvent(s, { type: 'input_audio_buffer.speech_started' });
  assert.deepEqual(s, [{ itemId: 'x', text: 'plain', final: true }]);
});

test('pcm16 encoding clamps and is little-endian', () => {
  const bytes = Buffer.from(floatToPcm16Base64(new Float32Array([0, 1, -1, 2])), 'base64');
  assert.deepEqual([...new Int16Array(bytes.buffer, bytes.byteOffset, 4)], [0, 32767, -32768, 32767]);
});

test('resample changes length by the rate ratio and interpolates', () => {
  assert.equal(resample(new Float32Array(480), 48000, 24000).length, 240);
  assert.deepEqual([...resample(new Float32Array([0, 1]), 1, 2)], [0, 0.5, 1, 1]);
});
