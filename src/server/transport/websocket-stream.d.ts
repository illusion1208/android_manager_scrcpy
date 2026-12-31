import { PromiseResolver, delay } from "@yume-chan/async";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";

export interface WebSocketStreamOptions {
    protocols?: string;
    signal?: AbortSignal | undefined;
}

export interface WebSocketStreamOpenEvent {
    extensions: string;
    protocol: string;
    readable: ReadableStream<Uint8Array | string>;
    writable: WritableStream<ArrayBuffer | ArrayBufferView | string>;
}

export interface WebSocketStreamCloseEvent {
    closeCode: number;
    reason: string;
}

export interface WebSocketStreamCloseOptions {
    closeCode: number;
    reason: string;
}

export class WebSocketStream {
    #socket: WebSocket;
    #opened = new PromiseResolver<WebSocketStreamOpenEvent>();
    #closed = new PromiseResolver<WebSocketStreamCloseEvent>();

    constructor(url: string, options?: WebSocketStreamOptions) {
        this.url = url;
        this.#socket = new WebSocket(url, options?.protocols);
        this.#socket.binaryType = "arraybuffer";

        let opened = false;
        let closedResolved = false;

        const resolveClosed = (closeCode: number, reason: string) => {
            if (closedResolved) {
                return;
            }
            closedResolved = true;
            this.#closed.resolve({ closeCode, reason });
        };

        this.#socket.onopen = () => {
            opened = true;

            this.#opened.resolve({
                extensions: this.#socket.extensions,
                protocol: this.#socket.protocol,
                readable: new ReadableStream({
                    start: (controller) => {
                        this.#socket.onmessage = (event) => {
                            if (typeof event.data === "string") {
                                controller.enqueue(event.data);
                            } else {
                                controller.enqueue(new Uint8Array(event.data));
                            }
                        };

                        this.#socket.onerror = () => {
                            try {
                                controller.error(new Error("websocket error"));
                            } catch {
                                // ignore
                            }
                        };

                        this.#socket.onclose = (e) => {
                            try {
                                controller.close();
                            } catch {
                                // ignore
                            }
                            resolveClosed(e.code, e.reason);
                        };
                    },
                }),
                writable: new WritableStream({
                    write: async (chunk) => {
                        while (this.#socket.readyState === WebSocket.OPEN && this.#socket.bufferedAmount > 8 * 1024 * 1024) {
                            await delay(10);
                        }
                        if (this.#socket.readyState !== WebSocket.OPEN) {
                            throw new Error("WebSocket is not open");
                        }
                        this.#socket.send(chunk);
                    },
                    close: () => {
                        if (this.#socket.readyState === WebSocket.OPEN || this.#socket.readyState === WebSocket.CONNECTING) {
                            this.#socket.close();
                        }
                    },
                }),
            });
        };

        this.#socket.onerror = () => {
            if (!opened) {
                this.#opened.reject(new Error("websocket error"));
            }
        };

        this.#socket.onclose = (e) => {
            if (!opened) {
                this.#opened.reject(new Error(e.reason || `WebSocket closed (${e.code})`));
            }
            resolveClosed(e.code, e.reason);
        };
    }

    url: string;

    get opened(): Promise<WebSocketStreamOpenEvent> {
        return this.#opened.promise;
    }

    get closed(): Promise<WebSocketStreamCloseEvent> {
        return this.#closed.promise;
    }

    close(options?: WebSocketStreamCloseOptions) {
        if (this.#socket.readyState === WebSocket.OPEN || this.#socket.readyState === WebSocket.CONNECTING) {
            this.#socket.close(options?.closeCode, options?.reason);
        }
    }
}
