import React, { useEffect, useRef, useState } from 'react';

import {
  appendAudio,
  applyRealtimeEvent,
  REALTIME_SAMPLE_RATE,
  resample,
  sessionUpdate,
  type RealtimeEvent,
  type TranscriptSegment,
} from '../services/realtime';

interface Props {
  model: string;
  file: File | null;
  language: string;
}

type Status = 'idle' | 'connecting' | 'streaming' | 'finishing';

const CHUNK_SECONDS = 0.1;
// After commit, close once the server has been quiet this long.
const IDLE_CLOSE_MS = 3000;

// Taps raw mic samples off the audio thread. Zero outputs keeps the node processing
// without routing the mic to the speakers.
const WORKLET = `registerProcessor('pcm-tap', class extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; }
});`;

const decodeFile = async (file: File): Promise<Float32Array> => {
  // OfflineAudioContext decodes and resamples to 24 kHz in one step.
  const ctx = new OfflineAudioContext(1, 1, REALTIME_SAMPLE_RATE);
  const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    buffer.getChannelData(c).forEach((v, i) => (mono[i] += v / buffer.numberOfChannels));
  }
  return mono;
};

const segmentLabel = (s: TranscriptSegment) =>
  [s.speaker && `Speaker ${s.speaker}`, s.language].filter(Boolean).join(' · ');

export const RealtimeTranscriber: React.FC<Props> = ({ model, file, language }) => {
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState('');
  const [events, setEvents] = useState<RealtimeEvent[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const stopAudioRef = useRef<() => void>(() => {});
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const close = () => {
    stopAudioRef.current();
    clearTimeout(idleTimer.current);
    idleTimer.current = undefined;
    wsRef.current?.close();
    wsRef.current = null;
    setStatus('idle');
  };

  useEffect(() => close, []);

  const send = (msg: object) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify(msg));
  };

  const finish = () => {
    stopAudioRef.current();
    send({ type: 'input_audio_buffer.commit' });
    setStatus('finishing');
    idleTimer.current = setTimeout(close, IDLE_CLOSE_MS);
  };

  const connect = (): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      setSegments([]);
      setEvents([]);
      setError('');
      setStatus('connecting');
      // Same origin: the Vite proxy adds the API key and forwards the upgrade to LiteLLM.
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/realtime?model=${encodeURIComponent(model)}`);
      wsRef.current = ws;
      ws.onopen = () => {
        ws.send(JSON.stringify(sessionUpdate(model, language)));
        setStatus('streaming');
        resolve(ws);
      };
      ws.onmessage = e => {
        const event = JSON.parse(e.data) as RealtimeEvent;
        setEvents(prev => [...prev.slice(-49), event]);
        if (event.type === 'error') setError(('error' in event && event.error?.message) || 'Realtime error');
        setSegments(prev => applyRealtimeEvent(prev, event));
        if (idleTimer.current) {
          clearTimeout(idleTimer.current);
          idleTimer.current = setTimeout(close, IDLE_CLOSE_MS);
        }
      };
      ws.onerror = () => {
        setError('Realtime connection failed. Check the dev server log and that the model exists on the gateway.');
        reject(new Error('websocket error'));
      };
      ws.onclose = () => {
        stopAudioRef.current();
        setStatus('idle');
      };
    });

  const streamFile = async () => {
    if (!file) return setError('Select an audio file first.');
    try {
      const samples = await decodeFile(file);
      await connect();
      let cancelled = false;
      stopAudioRef.current = () => (cancelled = true);
      const chunk = REALTIME_SAMPLE_RATE * CHUNK_SECONDS;
      // Real-time pace, like a live source.
      for (let i = 0; i < samples.length && !cancelled; i += chunk) {
        send(appendAudio(samples.subarray(i, i + chunk)));
        await new Promise(r => setTimeout(r, CHUNK_SECONDS * 1000));
      }
      if (!cancelled) finish();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      close();
    }
  };

  const streamMic = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      // Default rate: Firefox can't connect a mic to a context at a different rate.
      const ctx = new AudioContext();
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      await connect();
      const node = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfOutputs: 0 });
      const pending: Float32Array[] = [];
      let pendingLength = 0;
      node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        pending.push(data);
        pendingLength += data.length;
        if (pendingLength < ctx.sampleRate * CHUNK_SECONDS) return;
        const joined = new Float32Array(pendingLength);
        pending.reduce((offset, part) => (joined.set(part, offset), offset + part.length), 0);
        pending.length = 0;
        pendingLength = 0;
        send(appendAudio(resample(joined, ctx.sampleRate, REALTIME_SAMPLE_RATE)));
      };
      ctx.createMediaStreamSource(stream).connect(node);
      stopAudioRef.current = () => {
        node.port.onmessage = null;
        stream.getTracks().forEach(t => t.stop());
        void ctx.close();
      };
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      close();
    }
  };

  const busy = status !== 'idle';
  const hasLabels = segments.some(s => s.speaker || s.language);

  return (
    <section className="bg-white shadow sm:rounded-lg border border-gray-100" aria-labelledby="rt-heading">
      <div className="px-4 py-5 sm:px-6 bg-gray-50 border-b border-gray-200 space-y-3">
        <h2 id="rt-heading" className="text-lg font-medium text-gray-900">
          Realtime transcription
        </h2>
        <p className="text-sm text-gray-600">
          Streams PCM16 audio to <code>{model}</code> over <code>/v1/realtime</code>. Speaker and language labels,
          context and translation are set in the gateway deployment, not per request.
        </p>
        <div className="flex flex-wrap gap-3">
          <button type="button" className="btn-primary" onClick={streamFile} disabled={busy || !file}>
            Stream selected file
          </button>
          <button type="button" className="btn-primary" onClick={streamMic} disabled={busy}>
            Use microphone
          </button>
          <button type="button" className="btn-secondary" onClick={status === 'streaming' ? finish : close} disabled={!busy}>
            {status === 'streaming' ? 'Stop' : 'Disconnect'}
          </button>
          <span className="self-center text-sm text-gray-600" role="status">
            {status === 'idle' ? '' : `${status[0].toUpperCase()}${status.slice(1)}…`}
          </span>
        </div>
        {!file && <p className="text-xs text-gray-600">Select a file on the left to stream it, or use the microphone.</p>}
      </div>

      {error && (
        <p role="alert" className="mx-4 mt-4 text-sm text-red-800 bg-red-50 border-l-4 border-red-500 p-3">
          {error}
        </p>
      )}

      <div className="px-4 py-5 sm:p-6 space-y-3 min-h-[100px]">
        {segments.length === 0 ? (
          <p className="text-gray-600 italic">No transcript yet.</p>
        ) : (
          // Only final segments are announced; live deltas would flood a screen reader.
          <ol className="space-y-3" aria-live="polite" aria-relevant="additions">
            {segments.map((s, i) => (
              <li key={`${s.itemId}-${i}`} className={s.final ? 'text-gray-900' : 'text-gray-600'} aria-hidden={s.final ? undefined : true}>
                {segmentLabel(s) && (
                  <span className="mr-2 inline-block rounded bg-indigo-100 px-1.5 py-0.5 text-xs font-medium text-indigo-900">
                    {segmentLabel(s)}
                  </span>
                )}
                <span lang={s.language}>{s.text}</span>
              </li>
            ))}
          </ol>
        )}
        {segments.length > 0 && !busy && (
          <p className="text-xs text-gray-600">
            {hasLabels
              ? '✓ Response includes speaker/language labels.'
              : 'No speaker/language labels in the response. Enable enable_speaker_diarization / enable_language_identification on the deployment.'}
          </p>
        )}
      </div>

      {events.length > 0 && (
        <details className="px-4 pb-4 sm:px-6">
          <summary className="cursor-pointer text-sm text-gray-700">Raw events (last {events.length})</summary>
          <pre className="mt-2 max-h-80 overflow-auto rounded bg-gray-900 p-3 text-[11px] text-green-400">
            {events.map(e => JSON.stringify(e)).join('\n')}
          </pre>
        </details>
      )}
    </section>
  );
};
