import { WebSocketMessageReader, WebSocketMessageWriter, toSocket } from 'vscode-ws-jsonrpc';
import { MonacoLanguageClient } from 'monaco-languageclient';
import type { MessageTransports } from 'vscode-languageclient/browser.js';

export class LSPClient {
  private client: MonacoLanguageClient | null = null;
  private socket: globalThis.WebSocket | null = null;

  constructor(
    private url: string,
    private language: string
  ) {}

  public connect() {
    if (this.client) return;

    this.socket = new globalThis.WebSocket(this.url);
    const socket = toSocket(this.socket);

    const reader = new WebSocketMessageReader(socket);
    const writer = new WebSocketMessageWriter(socket);

    this.client = this.createLanguageClient({ reader, writer });
    this.client.start();
  }

  private createLanguageClient(transports: MessageTransports): MonacoLanguageClient {
    return new MonacoLanguageClient({
      name: `${this.language} Language Client`,
      clientOptions: {
        documentSelector: [{ language: this.language }],
      },
      messageTransports: transports,
    });
  }

  public disconnect() {
    if (this.client) {
      this.client.stop();
      this.client = null;
    }
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }
}
