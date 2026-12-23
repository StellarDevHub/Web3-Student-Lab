'use client';

import { useEffect, useRef, useState } from 'react';

import {
  LAB_IFRAME_SANDBOX,
  buildEnvelope,
  createSessionToken,
  isAllowedLabOrigin,
  parseEnvelope,
  validateEnvelope,
  type PublicWalletContext,
} from '@/microfrontends/sandbox/protocol';

/**
 * A self-contained demo lab, served via `srcdoc` so this works with zero
 * external hosting. It only ever talks to the host through the postMessage
 * protocol, and actively demonstrates that it cannot read the parent's
 * cookies or localStorage — the sandbox enforces this at the platform level,
 * not by convention.
 */
const DEMO_LAB_SRCDOC = String.raw`
<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;font-family:monospace;background:#020617;color:#e2e8f0;padding:16px;">
  <div id="root">booting…</div>
  <script>
    (function () {
      var root = document.getElementById('root');
      var token = null;
      var port = null;
      var VERSION = 1;

      function send(type, payload) {
        if (port) {
          port.postMessage({ version: VERSION, type: type, token: token, payload: payload });
        }
      }

      function isolationProof() {
        var cookieAccess = 'blocked';
        var storageAccess = 'blocked';
        try { cookieAccess = document.cookie.length >= 0 ? 'READABLE (' + document.cookie.length + ' chars)' : 'blocked'; } catch (e) { cookieAccess = 'blocked: ' + e.message; }
        try { storageAccess = window.localStorage ? 'READABLE' : 'blocked'; } catch (e) { storageAccess = 'blocked: ' + e.message; }
        return { cookieAccess: cookieAccess, storageAccess: storageAccess, origin: window.origin };
      }

      function handleHostMessage(event) {
        if (event.source !== parent || !event.data || event.data.type !== 'host:channel') return;
        if (!event.ports || !event.ports[0]) return;

        port = event.ports[0];
        port.onmessage = function (portEvent) {
          var msg = portEvent.data;
          if (!msg || typeof msg !== 'object') return;

          if (msg.type === 'host:handshake') {
            token = msg.payload.token;
            send('lab:request-wallet-context', {});
            return;
          }

          if (msg.type === 'host:wallet-context') {
            var proof = isolationProof();
            root.textContent =
              'lab connected — session token accepted\n' +
              'wallet (read-only, via host): ' + JSON.stringify(msg.payload) + '\n' +
              "this frame's own origin: " + proof.origin + '\n' +
              'document.cookie: ' + proof.cookieAccess + '\n' +
              'window.localStorage: ' + proof.storageAccess;
            send('lab:log', { message: 'rendered wallet context read-only' });
          }
        };
        port.start();
      }

      window.addEventListener('message', handleHostMessage);
      parent.postMessage(
        { version: VERSION, type: 'lab:ready', token: null, payload: {} },
        '*'
      );
    })();
  </script>
</body>
</html>
`;

export interface SandboxedLabFrameProps {
  wallet: PublicWalletContext;
  /** Exact origins allowed to host remote labs. The built-in srcdoc demo uses the opaque `null` origin. */
  allowedOrigins?: string[];
  /** A real third-party deployment URL. Omit to use the built-in srcdoc demo lab. */
  src?: string;
  title?: string;
}

type ConnectionState = 'connecting' | 'handshaking' | 'connected' | 'error';

/**
 * Mounts a third-party (or, by default, a bundled demo) lab inside a hardened
 * sandbox: an opaque-origin srcdoc demo or an explicitly allowed remote
 * origin, with a per-mount session token and a narrow, read-only wallet view.
 */
export function SandboxedLabFrame({
  wallet,
  allowedOrigins,
  src,
  title = 'Sandboxed lab',
}: SandboxedLabFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const tokenRef = useRef<string | null>(null);
  const [state, setState] = useState<ConnectionState>('connecting');
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [safeRemoteSrc, setSafeRemoteSrc] = useState<string | null>(null);

  useEffect(() => {
    // Reset this privilege gate when the source or allowlist changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSafeRemoteSrc(null);
    const trustedOrigins = allowedOrigins ?? (src ? [] : ['null']);
    let remoteOrigin: string | null = null;
    if (src) {
      try {
        const url = new URL(src, window.location.href);
        remoteOrigin = url.origin;
        if (
          (url.protocol !== 'https:' && url.protocol !== 'http:') ||
          remoteOrigin === window.location.origin ||
          !isAllowedLabOrigin(remoteOrigin, trustedOrigins)
        ) {
          setState('error');
          setError('Remote labs must use an explicitly allowed, cross-origin HTTP(S) URL.');
          return;
        }
      } catch {
        setState('error');
        setError('Remote lab URL is invalid.');
        return;
      }
      setSafeRemoteSrc(src);
    }

    tokenRef.current = createSessionToken();
    setState('connecting');
    setError(null);
    setLog([]);
    let channel: MessageChannel | null = null;

    const handleLabMessage = (data: unknown) => {
      const envelope = parseEnvelope(data);
      const result = validateEnvelope(envelope, tokenRef.current);
      if (!result.ok || !envelope) {
        setError(`Dropped an unauthenticated message: ${result.reason ?? 'unknown'}`);
        return;
      }

      if (envelope.type === 'lab:request-wallet-context') {
        setState('connected');
        channel?.port1.postMessage(buildEnvelope('host:wallet-context', tokenRef.current, wallet));
        return;
      }

      if (envelope.type === 'lab:log') {
        const payload = envelope.payload as { message?: string };
        setLog((prev) => [...prev, payload.message ?? JSON.stringify(payload)]);
      }
    };

    const handleMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current;
      if (!iframe || event.source !== iframe.contentWindow) return;

      const originAllowed = src
        ? event.origin !== 'null' &&
          event.origin === remoteOrigin &&
          isAllowedLabOrigin(event.origin, trustedOrigins)
        : event.origin === 'null' && isAllowedLabOrigin(event.origin, trustedOrigins);
      if (!originAllowed) {
        setError(`Rejected message from untrusted origin "${event.origin}"`);
        return;
      }

      const envelope = parseEnvelope(event.data);

      if (envelope?.type === 'lab:ready') {
        if (channel) return;
        // The port is transferred only after validating both the iframe window
        // and its expected origin. Session and wallet data stay on the port.
        setState('handshaking');
        channel = new MessageChannel();
        channel.port1.onmessage = (portEvent) => handleLabMessage(portEvent.data);
        channel.port1.start();
        const handshake = buildEnvelope('host:handshake', null, { token: tokenRef.current });
        channel.port1.postMessage(handshake);
        iframe.contentWindow?.postMessage(
          { type: 'host:channel' },
          event.origin === 'null' ? '*' : event.origin,
          [channel.port2]
        );
        return;
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      channel?.port1.close();
      channel?.port2.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- wallet is read fresh via closure; re-running per-render would reset the session token.
  }, [allowedOrigins, src]);

  return (
    <div className="rounded-2xl border border-white/10 bg-black/40 p-4">
      <div className="mb-3 flex items-center justify-between">
        <p className="text-[10px] tracking-[0.2em] text-zinc-500 uppercase">{title}</p>
        <span
          className={`rounded px-2 py-0.5 text-[10px] uppercase tracking-wide ${
            state === 'connected'
              ? 'bg-emerald-500/20 text-emerald-400'
              : state === 'error'
                ? 'bg-red-500/20 text-red-400'
                : 'bg-zinc-800 text-zinc-400'
          }`}
        >
          {state}
        </span>
      </div>

      <iframe
        ref={iframeRef}
        key={src ? `${src}:${safeRemoteSrc === src ? 'trusted' : 'opaque'}` : 'demo'}
        title={title}
        sandbox={
          src && safeRemoteSrc === src
            ? `${LAB_IFRAME_SANDBOX} allow-same-origin`
            : LAB_IFRAME_SANDBOX
        }
        {...(src ? { src } : { srcDoc: DEMO_LAB_SRCDOC })}
        className="h-56 w-full rounded-xl border border-white/10 bg-slate-950"
      />

      {error && <p className="mt-2 text-[11px] text-red-400">{error}</p>}
      {log.length > 0 && (
        <ul className="mt-2 space-y-1 text-[11px] text-zinc-500">
          {log.map((entry, i) => (
            <li key={i}>· {entry}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
