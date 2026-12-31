/**
 * ADB 设备管理路由
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { AdbServerClient, Adb, AdbDaemonTransport, type AdbPacketData, type AdbPacketInit } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import type { AdbTransport } from "@yume-chan/adb";
import { WebSocket } from "ws";
import { type ReadableWritablePair, Consumable, ReadableStream, TextDecoderStream } from "@yume-chan/stream-extra";
import { AdbScrcpyClient } from "@yume-chan/adb-scrcpy";
import { DefaultServerPath } from "@yume-chan/scrcpy";
import { BIN, VERSION } from "@yume-chan/fetch-scrcpy-server";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { pipeline } from "stream/promises";
import { execFile } from "child_process";
import { promisify } from "util";
import { config } from "../config.js";
import { AdbDaemonDirectSocketsDevice } from "../transport/adb-daemon-direct-sockets";
import { AdbNodeJsCredentialStore } from "../credential-store";
import { prisma } from "../prisma.js";
import { WS } from "../transport/socket-websocket.ts";
import { toUsablePngBuffer } from "../utils/png.utils.js";
import type { DeviceInfo, DeviceResponse, DeviceBasicInfo } from "../../types/device.types";

const execFileAsync = promisify(execFile);

const credentialStore = new AdbNodeJsCredentialStore();
const WS_HEARTBEAT_INTERVAL_MS = 25_000;
const WS_HEARTBEAT_TIMEOUT_MS = 10_000;
const TRANSPORT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEVICE_INFO_TTL_MS = 15_000;
const DEVICE_LIST_BROADCAST_DEBOUNCE_MS = 150;
type RegisteredDeviceLite = {
    serial_no: string;
    market_name: string | null;
    model: string | null;
};

type TransportCacheEntry = {
    transport: AdbTransport;
    lastUsedAt: number;
    activeSockets: number;
};

type DeviceInfoCacheEntry = {
    info: DeviceInfo;
    expiresAt: number;
};

type DevicePowerState = {
    screenOff: boolean;
    screenState: string;
    interactive: boolean | null;
    wakefulness: string | null;
};

function normalizeSerial(serial: string): string {
    return serial.trim().toLowerCase();
}

function mergeDeviceInfos(basicInfos: DeviceBasicInfo[], registeredDevices: RegisteredDeviceLite[]): DeviceBasicInfo[] {
    const onlineSerials = new Set(basicInfos.map((device) => normalizeSerial(device.serial)));
    const registeredDeviceInfos = registeredDevices
        .filter((device) => !onlineSerials.has(normalizeSerial(device.serial_no)))
        .map((device): DeviceBasicInfo => ({
            serial: device.serial_no,
            state: "offline",
            model: device.market_name || '',
            product: device.serial_no || '',
            device: device.model || '',
            transportId: Number(-1)
        }));

    return [...basicInfos, ...registeredDeviceInfos];
}

function attachHeartbeat(socket: WebSocket, logger: FastifyInstance["log"], channel: string): () => void {
    let isAlive = true;
    let pongTimeout: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
        clearInterval(interval);
        if (pongTimeout) {
            clearTimeout(pongTimeout);
            pongTimeout = null;
        }
        socket.off("pong", onPong);
    };

    const onPong = () => {
        isAlive = true;
        if (pongTimeout) {
            clearTimeout(pongTimeout);
            pongTimeout = null;
        }
    };

    socket.on("pong", onPong);

    const interval = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) {
            cleanup();
            return;
        }

        if (!isAlive) {
            logger.warn({ channel }, "WebSocket heartbeat timeout, terminating stale connection");
            socket.terminate();
            cleanup();
            return;
        }

        isAlive = false;
        try {
            socket.ping();
            pongTimeout = setTimeout(() => {
                if (!isAlive && socket.readyState === WebSocket.OPEN) {
                    logger.warn({ channel }, "WebSocket pong not received in time, terminating connection");
                    socket.terminate();
                }
            }, WS_HEARTBEAT_TIMEOUT_MS);
        } catch (error) {
            logger.warn({ channel, error }, "Failed to send WebSocket ping");
            socket.terminate();
            cleanup();
        }
    }, WS_HEARTBEAT_INTERVAL_MS);

    socket.on("close", cleanup);
    socket.on("error", cleanup);
    return cleanup;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    });
    try {
        return await Promise.race([promise, timeoutPromise]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

async function runShellCommand(adb: Adb, command: string): Promise<string> {
    const process = await adb.subprocess.shellProtocol!.spawn(command);
    let output = "";
    for await (const chunk of process.stdout.pipeThrough(new TextDecoderStream())) {
        output += chunk;
    }
    return output.trim();
}

function normalizeScreenState(rawState: string | undefined | null): string {
    const normalized = rawState?.trim().toUpperCase();
    if (!normalized) {
        return "UNKNOWN";
    }

    switch (normalized) {
        case "0":
        case "UNKNOWN":
            return "UNKNOWN";
        case "1":
        case "OFF":
            return "OFF";
        case "2":
        case "ON":
            return "ON";
        case "3":
        case "DOZE":
            return "DOZE";
        case "4":
        case "DOZE_SUSPEND":
            return "DOZE_SUSPEND";
        case "5":
        case "VR":
            return "VR";
        case "6":
        case "ON_SUSPEND":
            return "ON_SUSPEND";
        default:
            return normalized;
    }
}

function parseDevicePowerState(powerDump: string, displayDump = ""): DevicePowerState {
    const wakefulnessMatch = powerDump.match(/mWakefulness=([A-Za-z_]+)/);
    const interactiveMatch = powerDump.match(/mInteractive=(true|false)/i);
    const screenStateMatch =
        powerDump.match(/Display Power:\s*state=([A-Za-z0-9_]+)/i) ??
        powerDump.match(/mScreenState=([A-Za-z0-9_]+)/i) ??
        displayDump.match(/mScreenState=([A-Za-z0-9_]+)/i) ??
        displayDump.match(/mGlobalDisplayState=([A-Za-z0-9_]+)/i) ??
        displayDump.match(/mDisplayState=([A-Za-z0-9_]+)/i) ??
        displayDump.match(/screenState=([A-Za-z0-9_]+)/i);

    const wakefulness = wakefulnessMatch?.[1]?.toUpperCase() ?? null;
    const interactive = interactiveMatch
        ? interactiveMatch[1].toLowerCase() === "true"
        : null;
    const screenState = normalizeScreenState(screenStateMatch?.[1]);
    const inferredScreenOffFromWakefulness = wakefulness === "ASLEEP";
    const screenOff = screenState === "OFF" || screenState === "DOZE" || screenState === "DOZE_SUSPEND"
        ? true
        : screenState === "UNKNOWN"
            ? inferredScreenOffFromWakefulness
            : false;

    return {
        screenOff,
        screenState,
        interactive,
        wakefulness,
    };
}

async function readDevicePowerState(adb: Adb): Promise<DevicePowerState> {
    const powerDump = await withTimeout(
        runShellCommand(adb, "dumpsys power | grep -E 'mWakefulness=|mInteractive=|Display Power:|mScreenState=' || true"),
        5000,
        "dumpsys power timeout",
    );
    let parsed = parseDevicePowerState(powerDump);

    if (parsed.screenState !== "UNKNOWN") {
        return parsed;
    }

    const displayDump = await withTimeout(
        runShellCommand(adb, "dumpsys display | grep -E 'mScreenState=|mGlobalDisplayState=|mDisplayState=|screenState=' || true"),
        5000,
        "dumpsys display timeout",
    );
    parsed = parseDevicePowerState(powerDump, displayDump);
    return parsed;
}

export async function adbRoutes(fastify: FastifyInstance) {

    // 初始化 ADB 客户端
    const connector = new AdbServerNodeTcpConnector(config.adb);
    const adbClient = new AdbServerClient(connector);
    fastify.log.info('ADB client initialized');

    // 读取 scrcpy server
    const server = await fs.readFile(BIN);
    fastify.log.info({ version: VERSION }, 'Scrcpy server loaded');

    // 模块内部状态
    const transportCache = new Map<string, TransportCacheEntry>();
    const pendingTransports = new Map<string, Promise<{ transport: AdbTransport | null; directTcpErrorMessage?: string }>>();
    const deviceInfoCache = new Map<string, DeviceInfoCacheEntry>();
    const wsClients = new Set<WebSocket>();
    let pendingDeviceBroadcast: DeviceBasicInfo[] | null = null;
    let deviceBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
    let isClosing = false;
    let trackRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let currentObserver: { stop(): unknown } | null = null;
    const loadRegisteredDevicesLite = async (): Promise<RegisteredDeviceLite[]> => {
        return await prisma.device.findMany({
            select: {
                serial_no: true,
                market_name: true,
                model: true,
            },
        });
    };
    const touchTransportEntry = (serial: string) => {
        const entry = transportCache.get(serial);
        if (entry) {
            entry.lastUsedAt = Date.now();
        }
        return entry ?? null;
    };
    const setTransportEntry = (serial: string, transport: AdbTransport) => {
        const existing = transportCache.get(serial);
        if (existing && existing.transport !== transport) {
            void Promise.resolve(existing.transport.close()).catch(() => undefined);
        }
        const entry: TransportCacheEntry = {
            transport,
            lastUsedAt: Date.now(),
            activeSockets: 0,
        };
        transportCache.set(serial, entry);
        return entry;
    };
    const closeTransportEntry = async (serial: string, reason: string) => {
        const entry = transportCache.get(serial);
        if (!entry) {
            return;
        }

        transportCache.delete(serial);
        deviceInfoCache.delete(serial);

        try {
            await entry.transport.close();
        } catch (error) {
            fastify.log.warn({ serial, error, reason }, "Failed to close cached transport");
        }
    };
    const mapAdbDevicesToBasicInfos = (devices: ReadonlyArray<{ serial: string; state: string; model?: string; product?: string; device?: string; transportId?: bigint | number }>) => {
        return devices.map((device): DeviceBasicInfo => ({
            serial: device.serial,
            state: device.state as DeviceBasicInfo["state"],
            model: device.model || "",
            product: device.product || "",
            device: device.device || "",
            transportId: Number(device.transportId),
        }));
    };
    const buildMergedDeviceInfos = async (basicInfos: DeviceBasicInfo[]) => {
        const registeredDevices = await loadRegisteredDevicesLite();
        return mergeDeviceInfos(basicInfos, registeredDevices);
    };
    const broadcastDeviceInfos = async (basicInfos: DeviceBasicInfo[]) => {
        const allDeviceInfos = await buildMergedDeviceInfos(basicInfos);
        const payload = JSON.stringify(allDeviceInfos);
        for (const client of wsClients) {
            if (client.readyState !== WebSocket.OPEN) {
                continue;
            }
            try {
                client.send(payload);
            } catch (error) {
                fastify.log.warn({ error }, "Failed to push device update over WebSocket");
            }
        }
    };
    const scheduleDeviceBroadcast = (basicInfos: DeviceBasicInfo[]) => {
        pendingDeviceBroadcast = basicInfos;
        if (deviceBroadcastTimer) {
            clearTimeout(deviceBroadcastTimer);
        }
        deviceBroadcastTimer = setTimeout(() => {
            const snapshot = pendingDeviceBroadcast;
            pendingDeviceBroadcast = null;
            deviceBroadcastTimer = null;
            if (snapshot) {
                void broadcastDeviceInfos(snapshot);
            }
        }, DEVICE_LIST_BROADCAST_DEBOUNCE_MS);
    };
    const cleanupIdleTransports = async () => {
        const now = Date.now();
        for (const [serial, entry] of transportCache) {
            if (entry.activeSockets > 0) {
                continue;
            }
            if (now - entry.lastUsedAt > TRANSPORT_IDLE_TTL_MS) {
                await closeTransportEntry(serial, "idle_ttl");
            }
        }

        for (const [serial, entry] of deviceInfoCache) {
            if (entry.expiresAt <= now) {
                deviceInfoCache.delete(serial);
            }
        }
    };
    const transportCleanupTimer = setInterval(() => {
        void cleanupIdleTransports();
    }, 60_000);
    const getOrCreateTransport = async (serial: string): Promise<{ transport: AdbTransport | null; directTcpErrorMessage?: string }> => {
        const existing = touchTransportEntry(serial)?.transport ?? null;
        if (existing) {
            return { transport: existing };
        }

        const inflight = pendingTransports.get(serial);
        if (inflight) {
            return await inflight;
        }

        const createPromise = (async (): Promise<{ transport: AdbTransport | null; directTcpErrorMessage?: string }> => {
            let directTcpErrorMessage: string | undefined;

            try {
                const devices = await adbClient.getDevices();
                const device = devices.find((d) => d.serial === serial);
                if (device) {
                    const transport = await adbClient.createTransport(device);
                    setTransportEntry(serial, transport);
                    return { transport };
                }
            } catch (e) {
                fastify.log.warn({ err: e, serial }, "Failed to create transport via ADB Client");
            }

            if (serial.includes(":")) {
                try {
                    const ipi = serial.split(":");
                    const device = new AdbDaemonDirectSocketsDevice({
                        host: ipi[0],
                        port: parseInt(ipi[1], 10),
                    });
                    const connection = await withTimeout(
                        device.connect(),
                        8000,
                        `Direct TCP connect timeout to ${serial}`
                    );
                    const transport = await withTimeout(AdbDaemonTransport.authenticate({
                        serial: device.serial,
                        connection,
                        credentialStore,
                    }),
                        8000,
                        `Direct TCP authentication timeout for ${serial}`
                    );
                    setTransportEntry(serial, transport);
                    return { transport };
                } catch (e) {
                    directTcpErrorMessage = e instanceof Error ? e.message : "Direct TCP connection failed";
                    fastify.log.error({ err: e, serial }, "Failed to create Direct TCP transport");
                }
            }

            return { transport: null, directTcpErrorMessage };
        })().finally(() => {
            pendingTransports.delete(serial);
        });

        pendingTransports.set(serial, createPromise);
        return await createPromise;
    };
    const createFreshTransport = async (serial: string): Promise<{ transport: AdbTransport | null; directTcpErrorMessage?: string }> => {
        let directTcpErrorMessage: string | undefined;

        try {
            const devices = await adbClient.getDevices();
            const device = devices.find((d) => d.serial === serial);
            if (device) {
                const transport = await adbClient.createTransport(device);
                return { transport };
            }
        } catch (e) {
            fastify.log.warn({ err: e, serial }, "Failed to create fresh transport via ADB Client");
        }

        if (serial.includes(":")) {
            try {
                const ipi = serial.split(":");
                const device = new AdbDaemonDirectSocketsDevice({
                    host: ipi[0],
                    port: parseInt(ipi[1], 10),
                });
                const connection = await withTimeout(
                    device.connect(),
                    8000,
                    `Direct TCP connect timeout to ${serial}`
                );
                const transport = await withTimeout(AdbDaemonTransport.authenticate({
                    serial: device.serial,
                    connection,
                    credentialStore,
                }),
                    8000,
                    `Direct TCP authentication timeout for ${serial}`
                );
                return { transport };
            } catch (e) {
                directTcpErrorMessage = e instanceof Error ? e.message : "Direct TCP connection failed";
                fastify.log.error({ err: e, serial }, "Failed to create fresh Direct TCP transport");
            }
        }

        return { transport: null, directTcpErrorMessage };
    };

    // 注册清理钩子（优雅关闭时执行）
    fastify.addHook('onClose', async () => {
        isClosing = true;
        fastify.log.info('Cleaning up ADB resources...');
        clearInterval(transportCleanupTimer);
        if (trackRetryTimer) {
            clearTimeout(trackRetryTimer);
            trackRetryTimer = null;
        }
        if (currentObserver) {
            try {
                await currentObserver.stop();
            } catch {
                // ignore
            }
            currentObserver = null;
        }
        if (deviceBroadcastTimer) {
            clearTimeout(deviceBroadcastTimer);
            deviceBroadcastTimer = null;
        }

        // 关闭所有 WebSocket 连接
        for (const client of wsClients) {
            if (client.readyState === 1) { // OPEN
                client.close(1001, 'Server shutting down');
            }
        }
        fastify.log.info({ count: wsClients.size }, 'WebSocket clients closed');

        // 关闭所有 Transport 连接
        for (const serial of [...transportCache.keys()]) {
            await closeTransportEntry(serial, "server_shutdown");
            fastify.log.debug({ serial }, 'Transport closed');
        }
        fastify.log.info({ count: transportCache.size }, 'Transport connections closed');
    });

    // 设备变化监听（断线自动重连）
    const startTrackDevices = (attempt = 0) => {
        if (isClosing) {
            return;
        }
        adbClient.trackDevices().then((observer) => {
            if (isClosing) {
                void observer.stop();
                return;
            }
            currentObserver = observer;
            attempt = 0;
            observer.onListChange(async (devices) => {
                fastify.log.debug({ count: devices.length }, 'Device list changed');

                const basicInfos = mapAdbDevicesToBasicInfos(devices);
                const onlineSerials = new Set(
                    basicInfos
                        .filter((device) => device.state === "device")
                        .map((device) => normalizeSerial(device.serial)),
                );

                for (const [serial, entry] of transportCache) {
                    if (entry.activeSockets === 0 && !onlineSerials.has(normalizeSerial(serial))) {
                        await closeTransportEntry(serial, "device_offline");
                    }
                }

                scheduleDeviceBroadcast(basicInfos);
            });
            observer.onError?.((error: unknown) => {
                if (isClosing) return;
                fastify.log.warn({ error }, "ADB trackDevices stream errored, scheduling retry");
                const delayMs = Math.min(1000 * 2 ** Math.min(attempt, 4), 15_000);
                trackRetryTimer = setTimeout(() => startTrackDevices(attempt + 1), delayMs);
            });
        }).catch((error) => {
            if (isClosing) return;
            const delayMs = Math.min(1000 * 2 ** Math.min(attempt, 4), 15_000);
            fastify.log.warn({ error, retryInMs: delayMs }, 'Failed to track devices, retrying');
            trackRetryTimer = setTimeout(() => startTrackDevices(attempt + 1), delayMs);
        });
    };
    startTrackDevices();

    // 认证 Hook
    // fastify.addHook('preValidation', async (request, reply) => {
    //     const cookies = cookie.parse(request.headers.cookie || "");
    //     if (request.ws && cookies.session !== config.auth.sessionToken) {
    //         return reply.code(401).send({error: "Unauthorized"});
    //     }
    // });

    // 获取设备列表（HTTP + WebSocket）
    fastify.route({
        method: 'GET',
        url: '/devices',
        handler: async (_req, reply) => {
            try {
                const devices = await adbClient.getDevices();
                const basicInfos = mapAdbDevicesToBasicInfos(devices);
                const allDeviceInfos = await buildMergedDeviceInfos(basicInfos);
                reply.setCookie("session", config.auth.sessionToken, {
                    path: "/",
                    httpOnly: true,
                    secure: process.env.NODE_ENV === 'production',
                    sameSite: "lax"
                }).send(allDeviceInfos);
            } catch (err) {
                reply.log.error(err, "Failed to get devices");
                reply.code(500).send({ error: "Failed to get devices" });
            }
        },
        wsHandler: async (socket) => {
            wsClients.add(socket);
            const detachHeartbeat = attachHeartbeat(socket, fastify.log, "/api/adb/devices");

            socket.on("close", () => {
                wsClients.delete(socket);
                detachHeartbeat();
            });

            try {
                let devices: any[] = [];
                try {
                    devices = await adbClient.getDevices();
                } catch (e) {
                    fastify.log.warn("Failed to get ADB devices (ADB server might be down), continuing with DB devices only");
                }

                const basicInfos = mapAdbDevicesToBasicInfos(devices);
                const allDeviceInfos = await buildMergedDeviceInfos(basicInfos);
                socket.send(JSON.stringify(allDeviceInfos));

            } catch (err) {
                fastify.log.error(err, 'Failed to send initial device list to WebSocket');
                // Don't close socket on error, to allow retry or keep connection alive
                // socket.close(); 
            }
        }
    });

    fastify.post("/wireless/connect", {
        schema: {
            body: {
                type: "object",
                required: ["address"],
                properties: {
                    address: { type: "string", minLength: 7, maxLength: 64 },
                },
            },
        },
    }, async (req: FastifyRequest<{ Body: { address: string } }>, reply) => {
        const address = req.body.address.trim();
        try {
            await withTimeout(
                adbClient.wireless.connect(address),
                8000,
                `Wireless connect timeout for ${address}`
            );
            return { success: true, address };
        } catch (error) {
            req.log.error({ error, address }, "Wireless connect failed");
            return reply.status(400).send({
                success: false,
                error: error instanceof Error ? error.message : "Wireless connect failed",
                address,
            });
        }
    });

    fastify.post("/wireless/pair", {
        schema: {
            body: {
                type: "object",
                required: ["pairAddress", "pairingCode"],
                properties: {
                    pairAddress: { type: "string", minLength: 7, maxLength: 64 },
                    pairingCode: { type: "string", minLength: 4, maxLength: 16 },
                    connectAddress: { type: "string", minLength: 7, maxLength: 64 },
                },
            },
        },
    }, async (req: FastifyRequest<{
        Body: { pairAddress: string; pairingCode: string; connectAddress?: string };
    }>, reply) => {
        const pairAddress = req.body.pairAddress.trim();
        const pairingCode = req.body.pairingCode.trim();
        const connectAddress = req.body.connectAddress?.trim();

        try {
            await withTimeout(
                adbClient.wireless.pair(pairAddress, pairingCode),
                10000,
                `Wireless pair timeout for ${pairAddress}`
            );

            if (connectAddress) {
                await withTimeout(
                    adbClient.wireless.connect(connectAddress),
                    8000,
                    `Wireless connect timeout for ${connectAddress}`
                );
            }

            return {
                success: true,
                pairAddress,
                connectAddress: connectAddress ?? null,
            };
        } catch (error) {
            req.log.error({ error, pairAddress, connectAddress }, "Wireless pair failed");
            return reply.status(400).send({
                success: false,
                error: error instanceof Error ? error.message : "Wireless pair failed",
                pairAddress,
                connectAddress: connectAddress ?? null,
            });
        }
    });

    // 获取单个设备信息（HTTP + WebSocket）
    fastify.get("/device/:serial/power-state", {
        schema: {
            params: {
                type: "object",
                required: ["serial"],
                properties: {
                    serial: { type: "string" },
                },
            },
        },
    }, async (req: FastifyRequest<{ Params: { serial: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial);
        const { transport, directTcpErrorMessage } = await getOrCreateTransport(serial);

        try {
            if (!transport) {
                if (directTcpErrorMessage) {
                    return reply.status(504).send({
                        error: directTcpErrorMessage,
                        hint: "Ensure device is reachable and Wireless Debugging is active.",
                    });
                }
                return reply.status(404).send({ error: "Device not found" });
            }

            const powerState = await readDevicePowerState(new Adb(transport));
            return {
                success: true,
                serial,
                ...powerState,
            };
        } catch (error) {
            await closeTransportEntry(serial, "power_state_error");
            req.log.error({ error, serial }, "Failed to get device power state");
            return reply.status(500).send({ error: "Failed to get device power state" });
        }
    });

    fastify.get("/device/:serial/screenshot", {
        schema: {
            params: {
                type: "object",
                required: ["serial"],
                properties: {
                    serial: { type: "string" },
                },
            },
        },
    }, async (req: FastifyRequest<{ Params: { serial: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial);
        const { transport, directTcpErrorMessage } = await createFreshTransport(serial);
        if (!transport) {
            if (directTcpErrorMessage) {
                return reply.status(504).send({
                    error: directTcpErrorMessage,
                    hint: "Ensure device is reachable and Wireless Debugging is active.",
                });
            }
            return reply.status(404).send({ error: "Device not found" });
        }

        try {
            const adb = new Adb(transport);
            const process = await adb.subprocess.shellProtocol!.spawn("screencap -p");
            const chunks: Uint8Array[] = [];
            let total = 0;
            const reader = process.stdout.getReader();

            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                if (value && value.length > 0) {
                    chunks.push(value);
                    total += value.length;
                }
            }

            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
                merged.set(chunk, offset);
                offset += chunk.length;
            }

            const buffer = toUsablePngBuffer(merged);
            return {
                success: true,
                serial,
                dataUrl: `data:image/png;base64,${buffer.toString("base64")}`,
            };
        } catch (error) {
            req.log.error({ error, serial }, "Failed to capture screenshot");
            return reply.status(500).send({ error: "Failed to capture screenshot" });
        } finally {
            try {
                await transport.close();
            } catch (closeError) {
                req.log.warn({ closeError, serial }, "Failed to close fresh screenshot transport");
            }
        }
    });
    fastify.post("/device/:serial/install-apk", {
        bodyLimit: 10 * 1024 * 1024 * 1024,
        schema: {
            params: {
                type: "object",
                required: ["serial"],
                properties: {
                    serial: { type: "string" },
                },
            },
            querystring: {
                type: "object",
                properties: {
                    filename: { type: "string" },
                },
            },
        },
    }, async (req: FastifyRequest<{ Params: { serial: string }; Querystring: { filename?: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        if (!serial || serial.startsWith("-") || !/^[A-Za-z0-9._:@-]+$/.test(serial)) {
            return reply.status(400).send({ error: "Invalid device serial" });
        }

        const rawName = (req.query.filename || "app.apk").trim();
        const safeBase = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_") || "app.apk";
        const ext = path.extname(safeBase).toLowerCase();
        const allowedExts = new Set([".apk", ".xapk", ".apks", ".apkm", ".zip"]);
        if (!allowedExts.has(ext)) {
            return reply.status(400).send({
                error: `Unsupported file type "${ext || "unknown"}". Please upload .apk, .xapk, .apks, .apkm or .zip.`,
            });
        }

        const tmpDir = path.join(os.tmpdir(), `amc-apk-${crypto.randomUUID()}`);
        await fs.mkdir(tmpDir, { recursive: true });
        const filePath = path.join(tmpDir, safeBase);
        const adbServerArgs = ["-H", config.adb.host, "-P", String(config.adb.port)];

        try {
            const payloadStream = req.body as NodeJS.ReadableStream;
            if (!payloadStream || typeof (payloadStream as { pipe?: unknown }).pipe !== "function") {
                return reply.status(400).send({ error: "Expected binary upload stream (application/octet-stream)" });
            }

            await pipeline(payloadStream, fsSync.createWriteStream(filePath));
            const stat = await fs.stat(filePath);
            if (stat.size === 0) {
                return reply.status(400).send({ error: "Uploaded file is empty" });
            }

            if (/^[^/]+:\d+$/.test(serial)) {
                try {
                    const state = await execFileAsync("adb", [...adbServerArgs, "-s", serial, "get-state"], { timeout: 5000 });
                    if (!state.stdout.includes("device")) {
                        await execFileAsync("adb", [...adbServerArgs, "connect", serial], { timeout: 15000 });
                    }
                } catch {
                    await execFileAsync("adb", [...adbServerArgs, "connect", serial], { timeout: 15000 }).catch(() => {});
                }
            }

            const runAdb = async (args: string[], timeoutMs = 600_000) => {
                const { stdout, stderr } = await execFileAsync("adb", [...adbServerArgs, "-s", serial, ...args], {
                    timeout: timeoutMs,
                    maxBuffer: 16 * 1024 * 1024,
                });
                return `${stdout}\n${stderr}`.trim();
            };

            let installedApks: string[] = [];
            let pushedObb: string[] = [];
            let output = "";

            if (ext === ".apk") {
                output = await runAdb(["install", "-r", "-d", filePath]);
                installedApks = [safeBase];
            } else {
                const extractDir = path.join(tmpDir, "extracted");
                await fs.mkdir(extractDir, { recursive: true });
                await execFileAsync("unzip", ["-q", "-o", filePath, "-d", extractDir], {
                    timeout: 300_000,
                    maxBuffer: 16 * 1024 * 1024,
                });
                const realExtractRoot = await fs.realpath(extractDir);
                const isInsideExtract = async (candidate: string): Promise<boolean> => {
                    try {
                        const resolved = await fs.realpath(candidate);
                        return resolved === realExtractRoot || resolved.startsWith(`${realExtractRoot}${path.sep}`);
                    } catch {
                        return false;
                    }
                };

                const collectApks = async (dir: string): Promise<string[]> => {
                    const entries = await fs.readdir(dir, { withFileTypes: true });
                    const found: string[] = [];
                    for (const entry of entries) {
                        if (entry.name === "__MACOSX" || entry.isSymbolicLink()) continue;
                        const full = path.join(dir, entry.name);
                        if (!(await isInsideExtract(full))) continue;
                        if (entry.isDirectory()) {
                            found.push(...(await collectApks(full)));
                        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".apk")) {
                            found.push(full);
                        }
                    }
                    return found;
                };

                const apkFiles = await collectApks(extractDir);
                if (apkFiles.length === 0) {
                    return reply.status(400).send({ error: "No .apk files found inside archive" });
                }

                apkFiles.sort((a, b) => {
                    const aBase = path.basename(a).toLowerCase() === "base.apk" ? 0 : 1;
                    const bBase = path.basename(b).toLowerCase() === "base.apk" ? 0 : 1;
                    return aBase - bBase || a.localeCompare(b);
                });

                if (apkFiles.length === 1) {
                    output = await runAdb(["install", "-r", "-d", apkFiles[0]]);
                } else {
                    output = await runAdb(["install-multiple", "-r", "-d", ...apkFiles]);
                }
                installedApks = apkFiles.map((f) => path.basename(f));

                const obbRoot = path.join(extractDir, "Android", "obb");
                if (fsSync.existsSync(obbRoot) && (await isInsideExtract(obbRoot))) {
                    const obbDirs = await fs.readdir(obbRoot, { withFileTypes: true });
                    await runAdb(["shell", "mkdir", "-p", "/sdcard/Android/obb"], 15_000).catch(() => {});
                    for (const entry of obbDirs) {
                        if (entry.isSymbolicLink()) continue;
                        const srcPath = path.join(obbRoot, entry.name);
                        if (!(await isInsideExtract(srcPath))) continue;
                        await runAdb(["push", srcPath, "/sdcard/Android/obb/"]);
                        pushedObb.push(entry.name);
                    }
                }
            }

            if (/Failure\s*\[/i.test(output)) {
                return reply.status(400).send({ error: output });
            }

            return {
                success: true,
                serial,
                filename: safeBase,
                sizeBytes: stat.size,
                installedApks,
                pushedObb,
                output,
            };
        } catch (error: unknown) {
            const errObj = error as { stderr?: string; stdout?: string; message?: string } | null;
            const msg = [errObj?.stderr, errObj?.stdout, errObj?.message].filter(Boolean).join(" | ").trim() || "APK installation failed";
            req.log.error({ error, serial, filename: safeBase }, "APK installation failed");
            return reply.status(500).send({ error: msg.slice(0, 600) });
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    });

fastify.route({
        method: 'GET',
        url: '/device/:serial',
        schema: {
            querystring: {
                type: 'object',
                properties: {
                    serial: { type: 'string' },
                    service: { type: 'string' }
                }
            }
        },
        handler: async (req: FastifyRequest<{ Params: { serial: string }, Querystring: { service: string } }>, reply) => {
            const serial = decodeURIComponent(req.params.serial);
            const { transport, directTcpErrorMessage } = await getOrCreateTransport(serial);
            

            try {
                // 从缓存获取 如果transport失效 可能出现麻烦 无响应等
                

                if (!transport) {
                    if (directTcpErrorMessage) {
                        return reply.status(504).send({
                            message: directTcpErrorMessage,
                            hint: "Ensure device was paired (adb pair), host/port reachable, and wireless debugging is active.",
                        });
                    }
                    return reply.status(404).send({ message: "Device not found" });
                }

                const cachedInfo = deviceInfoCache.get(serial);
                if (cachedInfo && cachedInfo.expiresAt > Date.now()) {
                    return {
                        serial,
                        state: "device",
                        model: transport.banner.model || '',
                        product: transport.banner.product || transport.banner.model || '',
                        device: transport.banner.device || '',
                        maxPayloadSize: transport.maxPayloadSize,
                        features: transport.banner.features,
                        info: cachedInfo.info,
                    } satisfies DeviceResponse;
                }

                const deviceInfo = await parseDeviceInfo(new Adb(transport), fastify);

                // 保存或更新设备信息到数据库
                try {
                    await prisma.device.upsert({
                        where: {
                            serial_no: serial
                        },
                        update: {
                            android_id: deviceInfo.android_id,
                            boot_id: deviceInfo.boot_id,
                            ble_mac: deviceInfo.ble_mac,
                            model: deviceInfo.model,
                            market_name: deviceInfo.market_name,
                            version: deviceInfo.android_version,
                            kernel_ver: deviceInfo.kernel_version,
                            adb_enabled: deviceInfo.adb_enabled ? '1' : '0',
                            adb_port: deviceInfo.adb_port.toString(),
                            adb_status: deviceInfo.adb_status,
                            adb_pid: deviceInfo.adb_pid.toString(),
                            iface: deviceInfo.network_interface,
                            src_ip: deviceInfo.network_src_ip,
                            iface_ip: deviceInfo.network_ip,
                        },
                        create: {
                            serial_no: serial,
                            android_id: deviceInfo.android_id,
                            boot_id: deviceInfo.boot_id,
                            ble_mac: deviceInfo.ble_mac,
                            model: deviceInfo.model,
                            market_name: deviceInfo.market_name,
                            version: deviceInfo.android_version,
                            kernel_ver: deviceInfo.kernel_version,
                            adb_enabled: deviceInfo.adb_enabled ? '1' : '0',
                            adb_port: deviceInfo.adb_port.toString(),
                            adb_status: deviceInfo.adb_status,
                            adb_pid: deviceInfo.adb_pid.toString(),
                            iface: deviceInfo.network_interface,
                            src_ip: deviceInfo.network_src_ip,
                            iface_ip: deviceInfo.network_ip,
                        }
                    });
                    deviceInfoCache.set(serial, {
                        info: deviceInfo,
                        expiresAt: Date.now() + DEVICE_INFO_TTL_MS,
                    });
                    req.log.info({ serial: deviceInfo.serial_no || serial }, 'Device info saved to database');
                } catch (dbError) {
                    req.log.error(dbError, 'Failed to save device info to database');
                    // 不影响主流程，继续返回响应
                }

                // 返回符合 DeviceResponse 接口的数据
                const response: DeviceResponse = {
                    serial: serial,
                    state: "device",
                    model: transport.banner.model || '',
                    product: transport.banner.product || transport.banner.model || '',
                    device: transport.banner.device || '',
                    maxPayloadSize: transport.maxPayloadSize,
                    features: transport.banner.features,
                    info: deviceInfo,
                };

                return response;
            } catch (error) {
                await closeTransportEntry(serial, "device_info_error");
                req.log.error(error, "Failed to get device info");
                return reply.code(500).send({ error: "Failed to get device info" });
            }
        },
        wsHandler: async (client, req: FastifyRequest<{
            Params: { serial: string },
            Querystring: { service: string }
        }>) => {
            const serial = decodeURIComponent(req.params.serial);
            const { service } = req.query;

            req.log.info({ serial, service }, "WebSocket connection");

            if (!serial) {
                client.close(4000, "Serial number required");
                return;
            }
            let transportEntry = touchTransportEntry(serial);
            if (!transportEntry) {
                await getOrCreateTransport(serial);
                transportEntry = touchTransportEntry(serial);
            }
            const transport = transportEntry?.transport;
            if (!transportEntry || !transport) {
                client.close(4004, "Transport not found");
                return;
            }

            const detachHeartbeat = attachHeartbeat(client, req.log, `/api/adb/device/${serial}`);
            transportEntry.activeSockets += 1;
            client.on("close", () => {
                transportEntry.activeSockets = Math.max(0, transportEntry.activeSockets - 1);
                transportEntry.lastUsedAt = Date.now();
                detachHeartbeat();
            });

            try {

                // 推送 scrcpy server（如果需要）
                if (service.includes("com.genymobile.scrcpy.Server")) {
                    req.log.info("Pushing scrcpy server");
                    const adb = new Adb(transport);
                    await AdbScrcpyClient.pushServer(
                        adb,
                        new ReadableStream({
                            start(controller) {
                                controller.enqueue(new Uint8Array(server));
                                controller.close();
                            },
                        }),
                        DefaultServerPath
                    );
                }

                try {
                    const socket = await transport.connect(service);
                    await WS.build(socket, client, req)
                } catch (err) {
                    req.log.error(err, "ADB socket open failed")
                    client.close();
                    return;
                }
            } catch (error) {
                await closeTransportEntry(serial, "ws_connection_error");
                req.log.error(error, "WebSocket connection failed");
                client.close(4500, "Connection failed");
            }
        }
    });
}

async function parseDeviceInfo(adb: Adb, fastify: FastifyInstance): Promise<DeviceInfo> {
    // Batch all read-only metadata queries into ONE single ADB shell invocation (~10x faster than 30 parallel shells)
    const batchScript = [
        `p() { printf "__AMC_K__%s=%s\\n" "$1" "$2"; }`,
        `p serial_no "$(getprop ro.serialno 2>/dev/null)"`,
        `p android_id "$(settings get secure android_id 2>/dev/null)"`,
        `p ble_mac "$(settings get secure bluetooth_address 2>/dev/null)"`,
        `p boot_id "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"`,
        `p model "$(getprop ro.product.model 2>/dev/null)"`,
        `p market_name "$(getprop ro.product.vendor.marketname 2>/dev/null)"`,
        `p manufacturer "$(getprop ro.product.manufacturer 2>/dev/null)"`,
        `p brand "$(getprop ro.product.brand 2>/dev/null)"`,
        `p product "$(getprop ro.product.product 2>/dev/null)"`,
        `p device "$(getprop ro.product.device 2>/dev/null)"`,
        `p version "$(getprop ro.build.version.release 2>/dev/null)"`,
        `p sdk_version "$(getprop ro.build.version.sdk 2>/dev/null)"`,
        `p security_patch "$(getprop ro.build.version.security_patch 2>/dev/null)"`,
        `p kernel_ver "$(uname -r 2>/dev/null)"`,
        `p adb_enabled "$(settings get global adb_enabled 2>/dev/null)"`,
        `p adb_port "$(getprop service.adb.tcp.port 2>/dev/null)"`,
        `p adb_status "$(getprop init.svc.adbd 2>/dev/null)"`,
        `p adb_pid "$(pidof adbd 2>/dev/null)"`,
        `route_line="$(ip route get 1 2>/dev/null | head -n 1)"`,
        `iface="$(printf "%s\\n" "$route_line" | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p')"`,
        `src_ip="$(printf "%s\\n" "$route_line" | sed -n 's/.* src \\([^ ]*\\).*/\\1/p')"`,
        `iface_ip=""`,
        `[ -n "$iface" ] && iface_ip="$(ip -f inet addr show "$iface" 2>/dev/null | awk '/inet / {print $2; exit}' | cut -d/ -f1)"`,
        `p iface "$iface"`,
        `p src_ip "$src_ip"`,
        `p iface_ip "$iface_ip"`,
        `p cpu_info "$(grep -m1 '^Hardware' /proc/cpuinfo 2>/dev/null | cut -d: -f2)"`,
        `p cpu_cores "$(grep -c '^processor' /proc/cpuinfo 2>/dev/null)"`,
        `p mem_total "$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo 2>/dev/null)"`,
        `p mem_available "$(awk '/^MemAvailable:/ {print $2; exit}' /proc/meminfo 2>/dev/null)"`,
        `p storage_info "$(df -h /data 2>/dev/null | tail -n 1 | awk '{print $2,$3,$4,$5}')"`,
        `bat="$(dumpsys battery 2>/dev/null)"`,
        `p battery_level "$(printf "%s\\n" "$bat" | awk '/level:/ {print $2; exit}')"`,
        `p battery_status "$(printf "%s\\n" "$bat" | awk '/status:/ {print $2; exit}')"`,
        `p battery_temp "$(printf "%s\\n" "$bat" | awk '/temperature:/ {print $2; exit}')"`,
        `p screen_size "$(wm size 2>/dev/null | tail -n 1 | awk '{print $3}')"`,
        `p screen_density "$(wm density 2>/dev/null | grep Physical | head -n 1 | awk '{print $3}')"`,
        `p screen_orientation "$(dumpsys display 2>/dev/null | grep -m1 mCurrentOrientation | awk -F= '{print $2}')"`,
    ].join("; ");

    const info: Record<string, string> = {};
    try {
        const rawOutput = await withTimeout(
            runShellCommand(adb, batchScript),
            10_000,
            "Batch device info shell command timed out",
        );
        for (const line of rawOutput.split(/\r?\n/)) {
            if (!line.startsWith("__AMC_K__")) continue;
            const eqIdx = line.indexOf("=");
            if (eqIdx < 0) continue;
            const key = line.slice("__AMC_K__".length, eqIdx);
            const value = line.slice(eqIdx + 1).trim();
            info[key] = value;
        }
    } catch (error) {
        fastify.log.warn({ error, serial: adb.serial }, "Batch parseDeviceInfo failed");
    }

    const screenParts = (info.screen_size || "").split("x");

    // 解析并格式化某些字段（扁平结构）
    const deviceInfo: DeviceInfo = {
        // 基本信息
        serial: adb.serial,
        serial_no: info.serial_no || '',
        android_id: info.android_id || '',
        boot_id: info.boot_id || '',
        ble_mac: info.ble_mac || '',

        // 设备型号
        model: info.model || '',
        market_name: info.market_name || '',
        manufacturer: info.manufacturer || '',
        brand: info.brand || '',
        device: info.device || '',

        // 系统版本
        android_version: info.version || '',
        sdk_version: parseInt(info.sdk_version || '', 10) || 0,
        security_patch: info.security_patch || '',
        kernel_version: info.kernel_ver || '',

        // ADB 信息
        adb_enabled: info.adb_enabled === '1',
        adb_port: parseInt(info.adb_port || '', 10) || -1,
        adb_status: info.adb_status || '',
        adb_pid: parseInt(info.adb_pid || '', 10) || 0,

        // 网络信息
        network_interface: info.iface || '',
        network_ip: info.iface_ip || '',
        network_src_ip: info.src_ip || '',

        // 硬件信息
        cpu: info.cpu_info?.trim() || '',
        cpu_cores: parseInt(info.cpu_cores || '', 10) || 0,
        mem_total_kb: parseInt(info.mem_total || '', 10) || 0,
        mem_available_kb: parseInt(info.mem_available || '', 10) || 0,
        storage: info.storage_info || '',

        // 电池信息
        battery_level: parseInt(info.battery_level || '', 10) || 0,
        battery_status: parseInt(info.battery_status || '', 10) || 0,
        battery_temperature: parseInt(info.battery_temp || '', 10) || 0,

        // 屏幕信息
        screen_width: parseInt(screenParts[0] || '', 10) || 0,
        screen_height: parseInt(screenParts[1] || '', 10) || 0,
        screen_density: parseInt(info.screen_density || '', 10) || 0,
        screen_orientation: parseInt((info.screen_orientation || '').trim(), 10) || 0,
    };

    return deviceInfo;
}

