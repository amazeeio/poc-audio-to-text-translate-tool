import { defineConfig, loadEnv, type ProxyOptions } from 'vite';
import type { IncomingMessage } from 'node:http';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Browsers always send Origin on POST and websocket upgrades. Rejecting foreign origins
// stops other sites you visit from spending the key through this local proxy
// (multipart POSTs skip CORS preflight, and websockets ignore CORS entirely).
const isForeignOrigin = (req: IncomingMessage): boolean => {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
};

export default defineConfig(({ mode }) => {
  // '' prefix: read non-VITE_ vars too. The key is only used here, server side,
  // so it never ends up in the browser bundle.
  const env = loadEnv(mode, process.cwd(), '');
  const apiKey = env.LITELLM_API_KEY || env.VITE_LITELLM_API_KEY;
  const target = env.LITELLM_API_URL || env.VITE_LITELLM_API_URL || 'https://llm.us104.amazee.ai';
  if (!apiKey) console.warn('[vite] LITELLM_API_KEY is not set: /v1 requests will be rejected by LiteLLM.');

  const proxy: Record<string, ProxyOptions> = {
    '/v1': {
      target,
      changeOrigin: true,
      ws: true,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      bypass: (req, res) => {
        if (!isForeignOrigin(req)) return undefined;
        res?.writeHead(403).end('Forbidden origin');
        return false;
      },
      configure: p => {
        p.on('proxyReqWs', (_proxyReq, req, socket) => {
          if (isForeignOrigin(req)) socket.destroy();
        });
      },
    },
  };

  return {
    plugins: [react(), tailwindcss()],
    // Browser calls /v1/* same-origin; the proxy adds auth and forwards to LiteLLM.
    server: { port: 8000, proxy },
    preview: { port: 8000, proxy },
  };
});
