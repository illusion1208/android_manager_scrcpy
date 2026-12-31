import { WritableStream } from "@yume-chan/stream-extra";
import { WebSocket } from "ws";
import type { AdbSocket } from "@yume-chan/adb";
import type { FastifyRequest } from "fastify";
import { delay } from "@yume-chan/async";

export class WS {
    static async build(socket: AdbSocket, client: WebSocket, req: FastifyRequest) {
        client.binaryType = "arraybuffer";

        const writer = socket.writable.getWriter();
        let closed = false;
        let writeQueue: Promise<void> = Promise.resolve();

        const toUint8Array = (data: WebSocket.RawData): Uint8Array => {
            if (data instanceof ArrayBuffer) {
                return new Uint8Array(data);
            }
            if (ArrayBuffer.isView(data)) {
                return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            }
            if (Array.isArray(data)) {
                return Buffer.concat(data);
            }
            return new Uint8Array(Buffer.from(String(data)));
        };

        // Read from ADB socket and write to WebSocket with backpressure.
        void socket.readable.pipeTo(
            new WritableStream({
                async write(chunk) {
                    while (!closed && client.readyState === WebSocket.OPEN && client.bufferedAmount >= 1 * 1024 * 1024) {
                        await delay(10);
                    }
                    if (closed || client.readyState !== WebSocket.OPEN) {
                        return;
                    }
                    client.send(chunk);
                },
            }),
        ).catch((error) => {
            if (closed) {
                return;
            }
            req.log.warn({ error }, "ADB -> WebSocket pipe failed");
            if (client.readyState === WebSocket.OPEN) {
                client.close(1011, "Stream error");
            }
        });

        // Serialize WebSocket -> ADB writes to prevent concurrent writer race conditions.
        client.on("message", (message) => {
            if (closed || client.readyState !== WebSocket.OPEN) {
                return;
            }
            const payload = toUint8Array(message);
            if (client.readyState === WebSocket.OPEN) {
                client.pause();
            }
            writeQueue = writeQueue
                .then(async () => {
                    if (closed || client.readyState !== WebSocket.OPEN) {
                        return;
                    }
                    await writer.write(payload);
                })
                .catch((error) => {
                    if (closed) {
                        return;
                    }
                    req.log.warn({ error }, "WebSocket -> ADB write failed");
                    if (client.readyState === WebSocket.OPEN) {
                        client.close(1011, "Upstream write failed");
                    }
                })
                .finally(() => {
                    if (!closed && client.readyState === WebSocket.OPEN) {
                        client.resume();
                    }
                });
        });

        client.on("error", (error) => {
            req.log.warn({ error }, "WebSocket bridge error");
        });

        // Propagate ADB socket closure to WebSocket.
        void socket.closed
            .then(() => {
                if (closed) {
                    return;
                }
                req.log.info("ADB socket closed, closing WebSocket");
                if (client.readyState === WebSocket.OPEN) {
                    client.close();
                }
            })
            .catch((error) => {
                if (closed) {
                    return;
                }
                req.log.warn({ error }, "ADB socket closed with error");
                if (client.readyState === WebSocket.OPEN) {
                    client.close(1011, "ADB socket error");
                }
            });

        // Propagate WebSocket closure to ADB socket safely without releasing lock mid-write.
        client.on("close", () => {
            if (closed) {
                return;
            }
            closed = true;
            req.log.info("WebSocket closed, closing ADB socket");
            void writeQueue
                .catch(() => undefined)
                .finally(async () => {
                    try {
                        await writer.abort();
                    } catch {
                        // Ignore abort errors on already-closed writer
                    }
                    try {
                        writer.releaseLock();
                    } catch {
                        // Ignore lock release errors
                    }
                    await Promise.resolve(socket.close()).catch(() => undefined);
                });
        });
    }
}
