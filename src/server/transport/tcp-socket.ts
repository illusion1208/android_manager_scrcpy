import { PromiseResolver } from "@yume-chan/async";
import {
    PushReadableStream,
    tryClose,
    WritableStream,
    type ReadableStream,
} from "@yume-chan/stream-extra";
import { connect, type Socket } from "node:net";

export interface TCPSocketOptions {
    noDelay?: boolean | undefined;
    // Node.js only
    unref?: boolean | undefined;
}

export interface TCPSocketOpenInfo {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;

    remoteAddress: string;
    remotePort: number;

    localAddress: string;
    localPort: number;
}

export class TCPSocket {
    #socket: Socket;
    #opened = new PromiseResolver<TCPSocketOpenInfo>();
    get opened(): Promise<TCPSocketOpenInfo> {
        return this.#opened.promise;
    }

    constructor(remoteAddress: string, remotePort: number, options?: TCPSocketOptions) {
        this.#socket = connect(remotePort, remoteAddress);
        let settled = false;
        let streamError: ((error: unknown) => void) | null = null;
        let streamClose: (() => void) | null = null;

        if (options?.noDelay) {
            this.#socket.setNoDelay(true);
        }
        if (options?.unref) {
            this.#socket.unref();
        }

        this.#socket.on("connect", () => {
            if (settled) {
                return;
            }
            settled = true;

            const readable = new PushReadableStream<Uint8Array>((controller) => {
                streamError = (err) => {
                    try {
                        controller.error(err);
                    } catch {
                        // Already closed/errored
                    }
                };
                streamClose = () => tryClose(controller);

                this.#socket.on("data", async (data) => {
                    this.#socket.pause();
                    try {
                        await controller.enqueue(data);
                    } catch {
                        this.#socket.destroy();
                        return;
                    }
                    if (!this.#socket.destroyed) {
                        this.#socket.resume();
                    }
                });

                this.#socket.on("end", () => tryClose(controller));
                this.#socket.on("close", () => tryClose(controller));

                controller.abortSignal.addEventListener("abort", () => {
                    this.#socket.destroy();
                });
            });

            this.#opened.resolve({
                remoteAddress,
                remotePort,
                localAddress: this.#socket.localAddress!,
                localPort: this.#socket.localPort!,
                readable,
                writable: new WritableStream({
                    write: async (chunk) => {
                        if (this.#socket.destroyed || !this.#socket.writable) {
                            throw new Error("TCP socket is closed");
                        }
                        return new Promise<void>((resolve, reject) => {
                            const onError = (err: Error) => {
                                cleanup();
                                reject(err);
                            };
                            const onClose = () => {
                                cleanup();
                                reject(new Error("TCP socket closed during write"));
                            };
                            const onDrain = () => {
                                cleanup();
                                resolve();
                            };
                            const cleanup = () => {
                                this.#socket.off("error", onError);
                                this.#socket.off("close", onClose);
                                this.#socket.off("drain", onDrain);
                            };

                            if (!this.#socket.write(chunk)) {
                                this.#socket.once("drain", onDrain);
                                this.#socket.once("error", onError);
                                this.#socket.once("close", onClose);
                            } else {
                                resolve();
                            }
                        });
                    },
                    close: () => {
                        this.#socket.end();
                    },
                    abort: () => {
                        this.#socket.destroy();
                    },
                }),
            });
        });

        this.#socket.on("error", (error) => {
            if (!settled) {
                settled = true;
                this.#opened.reject(error);
                return;
            }
            streamError?.(error);
        });

        this.#socket.on("close", () => {
            if (!settled) {
                settled = true;
                this.#opened.reject(new Error("TCP socket closed before connecting"));
                return;
            }
            streamClose?.();
        });
    }
}
