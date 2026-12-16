// Live checks against the LiteLLM gateway: Soniox async + realtime return speaker and
// language labels. Run with `pnpm test:live`. Needs LITELLM_API_URL/KEY (or the VITE_
// names) in .env.development, ffmpeg, and an English speech sample (LIVE_AUDIO, default
// english-preview.mp3). Skips when any of those is missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const url = process.env.LITELLM_API_URL || process.env.VITE_LITELLM_API_URL;
const key = process.env.LITELLM_API_KEY || process.env.VITE_LITELLM_API_KEY;
const audio = process.env.LIVE_AUDIO || 'english-preview.mp3';
const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const skip = !url || !key ? 'no LITELLM_API_URL/KEY' : !existsSync(audio) ? `no ${audio}` : false;

for (const model of ['stt-async-v6', 'stt-async-v5']) {
  test(`${model}: diarization and language tags in text`, { skip, timeout: 300_000 }, async () => {
    const form = new FormData();
    form.append('file', new Blob([readFileSync(audio)]), audio);
    form.append('model', model);
    form.append('response_format', 'json');
    form.append('enable_speaker_diarization', 'true');
    form.append('enable_language_identification', 'true');
    const res = await fetch(`${url}/v1/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form });
    const body = await res.text();
    assert.equal(res.status, 200, body);
    const { text } = JSON.parse(body);
    assert.match(text, /^Speaker \d+:/m, 'speaker label');
    assert.match(text, /^\[en\] /m, 'language label');
  });
}

for (const model of ['stt-rt-v6', 'stt-rt-v5']) {
  test(`${model}: realtime deltas and segments carry speaker/language`, { skip: skip || (!hasFfmpeg && 'no ffmpeg'), timeout: 120_000 }, async () => {
    const pcm = execFileSync('ffmpeg', ['-loglevel', 'error', '-t', '20', '-i', audio, '-ac', '1', '-ar', '24000', '-f', 's16le', '-']);
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/v1/realtime?model=${model}`, ['realtime', `openai-insecure-api-key.${key}`]);
    const events = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no completed event; got ${events.map(e => e.type)}`)), 90_000);
      ws.onerror = () => reject(new Error('websocket error'));
      ws.onmessage = e => {
        const event = JSON.parse(e.data);
        events.push(event);
        if (event.type === 'error') reject(new Error(e.data));
        if (event.type === 'conversation.item.input_audio_transcription.completed' && event.transcript) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onopen = async () => {
        ws.send(JSON.stringify({ type: 'transcription_session.update', session: { input_audio_format: 'pcm16', turn_detection: { type: 'server_vad' } } }));
        for (let i = 0; i < pcm.length && ws.readyState === WebSocket.OPEN; i += 4800) {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcm.subarray(i, i + 4800).toString('base64') }));
          await new Promise(r => setTimeout(r, 25));
        }
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      };
    }).finally(() => ws.close());
    const delta = events.find(e => e.type === 'conversation.item.input_audio_transcription.delta');
    const done = events.find(e => e.type === 'conversation.item.input_audio_transcription.completed' && e.transcript);
    assert.ok(delta.speaker && delta.language, `delta labels: ${JSON.stringify(delta)}`);
    assert.equal(done.segments?.[0]?.language, 'en', JSON.stringify(done));
    assert.ok(done.segments[0].speaker, 'segment speaker');
  });
}
