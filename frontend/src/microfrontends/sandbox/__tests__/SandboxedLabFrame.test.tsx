import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SandboxedLabFrame } from '@/microfrontends/sandbox/SandboxedLabFrame';

class TestMessagePort {
  onmessage: ((event: MessageEvent) => void) | null = null;
  sent: unknown[] = [];
  start = vi.fn();
  close = vi.fn();

  postMessage(message: unknown) {
    this.sent.push(message);
  }

  receive(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

class TestMessageChannel {
  port1 = new TestMessagePort();
  port2 = new TestMessagePort();

  constructor() {
    channels.push(this);
  }
}

const channels: TestMessageChannel[] = [];
let originalMessageChannel: PropertyDescriptor | undefined;
const wallet = {
  network: 'testnet' as const,
  publicKey: 'GABC',
  connected: true,
};

beforeEach(() => {
  channels.length = 0;
  originalMessageChannel = Object.getOwnPropertyDescriptor(globalThis, 'MessageChannel');
  Object.defineProperty(globalThis, 'MessageChannel', {
    configurable: true,
    value: TestMessageChannel,
  });
});

afterEach(() => {
  if (originalMessageChannel) {
    Object.defineProperty(globalThis, 'MessageChannel', originalMessageChannel);
  } else {
    Reflect.deleteProperty(globalThis, 'MessageChannel');
  }
});

describe('SandboxedLabFrame', () => {
  it('keeps the srcdoc demo opaque and renders its payload as text', () => {
    render(<SandboxedLabFrame wallet={wallet} />);
    const iframe = screen.getByTitle('Sandboxed lab') as HTMLIFrameElement;
    const srcdoc = iframe.getAttribute('srcdoc') ?? '';

    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(srcdoc).toContain('root.textContent');
    expect(srcdoc).not.toContain('root.innerHTML');
  });

  it('rejects opaque origins for remote labs', async () => {
    render(
      <SandboxedLabFrame
        wallet={wallet}
        src="https://labs.example.com/lab"
        allowedOrigins={['null']}
      />
    );

    const iframe = screen.getByTitle('Sandboxed lab');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    await waitFor(() =>
      expect(screen.getByText(/explicitly allowed, cross-origin HTTP\(S\) URL/)).toBeTruthy()
    );
  });

  it('preserves the exact allowed remote origin without granting same-origin to the host', async () => {
    render(
      <SandboxedLabFrame
        wallet={wallet}
        src="https://labs.example.com/lab"
        allowedOrigins={['https://labs.example.com']}
      />
    );

    await waitFor(() => {
      const iframe = screen.getByTitle('Sandboxed lab');
      expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-same-origin');
    });
  });

  it('sends the session and wallet handshake only through the transferred message port', () => {
    render(<SandboxedLabFrame wallet={wallet} />);
    const iframe = screen.getByTitle('Sandboxed lab') as HTMLIFrameElement;
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { version: 1, type: 'lab:ready', token: null, payload: {} },
          origin: 'null',
          source: iframe.contentWindow,
        })
      );
    });

    const channel = channels[0];
    expect(channel).toBeDefined();
    expect(postMessage).toHaveBeenCalledWith({ type: 'host:channel' }, '*', [channel.port2]);
    expect(channel.port1.sent[0]).toMatchObject({ type: 'host:handshake' });

    const handshake = channel.port1.sent[0] as {
      token: null;
      payload: { token: string };
    };
    act(() => {
      channel.port1.receive({
        version: 1,
        type: 'lab:request-wallet-context',
        token: handshake.payload.token,
        payload: {},
      });
    });

    expect(channel.port1.sent[1]).toMatchObject({
      type: 'host:wallet-context',
      payload: wallet,
    });
  });
});
