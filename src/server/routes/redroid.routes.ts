/**
 * Redroid Multi-Instance Manager Routes (via Docker Engine Unix Socket REST API)
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import http from "node:http";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../config.js";

const execFileAsync = promisify(execFile);

const DOCKER_SOCKET = process.env.DOCKER_SOCKET || "/var/run/docker.sock";
const HOST_DATA_DIR = process.env.REDROID_HOST_DATA_DIR || "/var/lib/redroid/instances";
const CONTAINER_DATA_DIR = process.env.REDROID_CONTAINER_DATA_DIR || "/host-redroid/instances";

export type RedroidPreset = {
    id: string;
    label: string;
    image: string;
    android: string;
    translator: "libhoudini" | "libndk";
    gapps: boolean;
    note: string;
};

const REDROID_PRESETS: RedroidPreset[] = [
    {
        id: "a11-houdini-gapps",
        label: "Android 11 · Intel Houdini + CH Play (Khuyên dùng cho game)",
        image: "erstt/redroid:11.0.0_houdini_litegapps_ChromeOS",
        android: "11",
        translator: "libhoudini",
        gapps: true,
        note: "Dùng trình dịch ARM Intel libhoudini — tránh lỗi vfork/màn hình đen trên libndk (Epic Seven, game có anti-cheat).",
    },
    {
        id: "a12-houdini-wsa",
        label: "Android 12 · Intel Houdini WSA (Cài APK / QooApp)",
        image: "erstt/redroid:12.0.0_houdini_WSA",
        android: "12",
        translator: "libhoudini",
        gapps: false,
        note: "Houdini trích xuất từ Windows Subsystem for Android — nhẹ, ổn định cho game ARM64 cài APK/XAPK.",
    },
    {
        id: "a13-ndk-gapps",
        label: "Android 13 · libndk + CH Play",
        image: "erstt/redroid:13.0.0_ndk_litegapps_ChromeOS",
        android: "13",
        translator: "libndk",
        gapps: true,
        note: "Android 13 kèm LiteGApps (CH Play) và libndk ARM64 — hợp app thường & đa số game mới.",
    },
    {
        id: "a13-houdini",
        label: "Android 13 · Intel Houdini (Không GApps)",
        image: "erstt/redroid:13.0.0_houdini_ChromeOS",
        android: "13",
        translator: "libhoudini",
        gapps: false,
        note: "Android 13 dùng Intel libhoudini, cực nhẹ RAM, cài game trực tiếp bằng APK/XAPK.",
    },
    {
        id: "a15-ndk-gapps",
        label: "Android 15 · libndk + CH Play",
        image: "erstt/redroid:15.0.0_ndk_litegapps_AVD",
        android: "15",
        translator: "libndk",
        gapps: true,
        note: "Android 15 mới nhất kèm CH Play cho app yêu cầu SDK cao.",
    },
];

type DockerContainerSummary = {
    Id: string;
    Names?: string[];
    Image: string;
    State: string;
    Status: string;
    Created: number;
    Labels?: Record<string, string>;
    Ports?: Array<{ PrivatePort: number; PublicPort?: number; Type: string; IP?: string }>;
};

type DockerContainerInspect = {
    Id: string;
    Name: string;
    State?: { Status?: string; Running?: boolean; StartedAt?: string };
    Config?: { Image?: string; Cmd?: string[]; Labels?: Record<string, string> };
    HostConfig?: {
        Memory?: number;
        NanoCpus?: number;
        Binds?: string[];
        PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
    };
};

type RedroidCreateJob = {
    id: string;
    name: string;
    image: string;
    adbPort: number;
    status: "queued" | "pulling" | "creating" | "starting" | "connecting" | "completed" | "failed";
    message: string;
    createdAt: string;
    finishedAt?: string;
    containerId?: string;
    adbSerial?: string;
};

function dockerRequest<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    timeoutMs = 30_000,
): Promise<{ status: number; data: T }> {
    return new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : undefined;
        const req = http.request(
            {
                socketPath: DOCKER_SOCKET,
                path: apiPath,
                method,
                headers: payload
                    ? {
                        "Content-Type": "application/json",
                        "Content-Length": Buffer.byteLength(payload),
                    }
                    : undefined,
                timeout: timeoutMs,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => {
                    const raw = Buffer.concat(chunks).toString("utf8");
                    let parsed: unknown = raw;
                    if (raw.trim()) {
                        try {
                            parsed = JSON.parse(raw);
                        } catch {
                            parsed = raw;
                        }
                    } else {
                        parsed = {};
                    }
                    resolve({ status: res.statusCode ?? 500, data: parsed as T });
                });
            },
        );
        req.on("timeout", () => {
            req.destroy(new Error(`Docker API timeout: ${method} ${apiPath}`));
        });
        req.on("error", reject);
        if (payload) {
            req.write(payload);
        }
        req.end();
    });
}

function dockerPullImage(image: string, onProgress: (msg: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                socketPath: DOCKER_SOCKET,
                path: `/images/create?fromImage=${encodeURIComponent(image)}`,
                method: "POST",
                timeout: 600_000,
            },
            (res) => {
                let buffer = "";
                let lastError = "";
                res.on("data", (chunk: Buffer) => {
                    buffer += chunk.toString("utf8");
                    const lines = buffer.split("\n");
                    buffer = lines.pop() ?? "";
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (!trimmed) continue;
                        try {
                            const obj = JSON.parse(trimmed) as { status?: string; progress?: string; error?: string; id?: string };
                            if (obj.error) {
                                lastError = obj.error;
                            } else if (obj.status) {
                                onProgress(`${obj.status}${obj.id ? ` (${obj.id})` : ""}${obj.progress ? ` ${obj.progress}` : ""}`);
                            }
                        } catch {
                            // Ignore partial JSON lines
                        }
                    }
                });
                res.on("end", () => {
                    if (lastError) {
                        reject(new Error(lastError));
                        return;
                    }
                    if ((res.statusCode ?? 500) >= 400) {
                        reject(new Error(`Image pull failed (HTTP ${res.statusCode})`));
                        return;
                    }
                    resolve();
                });
            },
        );
        req.on("timeout", () => req.destroy(new Error("Docker image pull timed out")));
        req.on("error", reject);
        req.end();
    });
}

function stripDockerLogHeaders(raw: Buffer): string {
    // Docker multiplexed logs use 8-byte headers: [streamType(1), 0, 0, 0, size(4 big-endian)]
    if (raw.length < 8) {
        return raw.toString("utf8");
    }
    const first = raw[0];
    if (first !== 1 && first !== 2) {
        return raw.toString("utf8");
    }
    const out: Buffer[] = [];
    let offset = 0;
    while (offset + 8 <= raw.length) {
        const streamType = raw[offset];
        if (streamType !== 0 && streamType !== 1 && streamType !== 2) {
            return raw.toString("utf8");
        }
        const frameSize = raw.readUInt32BE(offset + 4);
        offset += 8;
        if (offset + frameSize > raw.length) {
            out.push(raw.subarray(offset));
            break;
        }
        out.push(raw.subarray(offset, offset + frameSize));
        offset += frameSize;
    }
    return Buffer.concat(out).toString("utf8");
}

function parseRedroidCmd(cmd: string[] = []) {
    const props: Record<string, string> = {};
    for (const arg of cmd) {
        const eqIdx = arg.indexOf("=");
        if (eqIdx > 0) {
            props[arg.slice(0, eqIdx)] = arg.slice(eqIdx + 1);
        }
    }
    return {
        gpuMode: props["androidboot.redroid_gpu_mode"] || "host",
        width: Number.parseInt(props["androidboot.redroid_width"] || "720", 10) || 720,
        height: Number.parseInt(props["androidboot.redroid_height"] || "1280", 10) || 1280,
        dpi: Number.parseInt(props["androidboot.redroid_dpi"] || "320", 10) || 320,
        fps: Number.parseInt(props["androidboot.redroid_fps"] || "60", 10) || 60,
    };
}

function extractAdbPort(inspect: DockerContainerInspect, summary?: DockerContainerSummary): number | null {
    const bindings = inspect.HostConfig?.PortBindings?.["5555/tcp"];
    if (Array.isArray(bindings) && bindings[0]?.HostPort) {
        const p = Number.parseInt(bindings[0].HostPort, 10);
        if (Number.isInteger(p) && p > 0) return p;
    }
    const portInfo = summary?.Ports?.find((p) => p.PrivatePort === 5555 && p.PublicPort);
    return portInfo?.PublicPort ?? null;
}

function computeAdbSerial(adbPort: number | null): string | null {
    if (!adbPort) return null;
    // Standard Android ADB automatically discovers localhost odd ports 5555..5585 as emulator-(port-1)
    if (adbPort === 5555) return "emulator-5554";
    return `127.0.0.1:${adbPort}`;
}

export async function redroidRoutes(fastify: FastifyInstance) {
    const adbServerArgs = ["-H", config.adb.host, "-P", String(config.adb.port)];
    const createJobs = new Map<string, RedroidCreateJob>();

    const isDockerAvailable = () => fsSync.existsSync(DOCKER_SOCKET);

    const adbConnectPort = async (adbPort: number | null) => {
        if (!adbPort || adbPort === 5555) {
            return;
        }
        const addr = `127.0.0.1:${adbPort}`;
        for (let attempt = 0; attempt < 20; attempt++) {
            try {
                const { stdout } = await execFileAsync("adb", [...adbServerArgs, "connect", addr], { timeout: 6000 });
                if (/connected to|already connected/i.test(stdout)) {
                    return;
                }
            } catch {
                // Container may still be booting adbd
            }
            await new Promise((r) => setTimeout(r, 1500));
        }
    };

    // On server boot, reconnect any already-running Redroid containers on ports != 5555
    if (isDockerAvailable()) {
        const bootTimer = setTimeout(() => {
            void listRedroidInstances()
                .then((instances) => Promise.all(
                    instances
                        .filter((inst) => inst.running && inst.adbPort && inst.adbPort !== 5555)
                        .map((inst) => adbConnectPort(inst.adbPort)),
                ))
                .catch((err) => fastify.log.warn({ err }, "Initial Redroid ADB reconnect skipped"));
        }, 3000);
        bootTimer.unref();
    }

    const adbDisconnectPort = async (adbPort: number | null) => {
        if (!adbPort || adbPort === 5555) {
            return;
        }
        await execFileAsync("adb", [...adbServerArgs, "disconnect", `127.0.0.1:${adbPort}`], { timeout: 5000 }).catch(() => undefined);
    };

    const listRedroidInstances = async () => {
        const res = await dockerRequest<DockerContainerSummary[]>("GET", "/containers/json?all=true");
        if (res.status >= 400 || !Array.isArray(res.data)) {
            throw new Error("Failed to query Docker containers");
        }

        const matched = res.data.filter((c) => {
            const img = (c.Image || "").toLowerCase();
            const isRedroidImg = img.includes("redroid");
            const isLabeled = c.Labels?.["amc.managed"] === "redroid";
            return isRedroidImg || isLabeled;
        });

        const detailed = await Promise.all(
            matched.map(async (c) => {
                const insp = await dockerRequest<DockerContainerInspect>("GET", `/containers/${c.Id}/json`);
                const info = insp.data;
                const name = (info.Name || c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, "");
                const adbPort = extractAdbPort(info, c);
                const parsed = parseRedroidCmd(info.Config?.Cmd);
                const dataBind = info.HostConfig?.Binds?.find((b) => {
        const parts = b.split(":");
        return parts[1] === "/data";
    })?.split(":")[0] ?? null;

                return {
                    id: c.Id,
                    shortId: c.Id.slice(0, 12),
                    name,
                    image: info.Config?.Image || c.Image,
                    state: c.State,
                    status: c.Status,
                    running: Boolean(info.State?.Running),
                    adbPort,
                    adbSerial: computeAdbSerial(adbPort),
                    gpuMode: parsed.gpuMode,
                    width: parsed.width,
                    height: parsed.height,
                    dpi: parsed.dpi,
                    fps: parsed.fps,
                    memoryMb: info.HostConfig?.Memory ? Math.round(info.HostConfig.Memory / (1024 * 1024)) : 0,
                    cpus: info.HostConfig?.NanoCpus ? Number((info.HostConfig.NanoCpus / 1e9).toFixed(1)) : 0,
                    dataPath: dataBind,
                    managed: info.Config?.Labels?.["amc.managed"] === "redroid",
                    createdAt: new Date(c.Created * 1000).toISOString(),
                };
            }),
        );

        detailed.sort((a, b) => (a.adbPort ?? 9999) - (b.adbPort ?? 9999) || a.name.localeCompare(b.name));
        return detailed;
    };

    const pickNextFreeAdbPort = (usedPorts: Set<number>): number => {
        // Use even ports 5556, 5558, 5560... so ADB doesn't auto-duplicate them as emulator-* entries
        for (let port = 5556; port <= 5650; port += 2) {
            if (!usedPorts.has(port)) {
                return port;
            }
        }
        return 5560;
    };

    fastify.get("/status", async () => {
        const dockerAvailable = isDockerAvailable();
        const totalMb = Math.round(os.totalmem() / (1024 * 1024));
        const freeMb = Math.round(os.freemem() / (1024 * 1024));
        const hasGpu = fsSync.existsSync("/dev/dri/renderD128");
        let nextFreePort = 5556;

        if (dockerAvailable) {
            try {
                const instances = await listRedroidInstances();
                const used = new Set(instances.map((i) => i.adbPort).filter((p): p is number => typeof p === "number"));
                nextFreePort = pickNextFreeAdbPort(used);
            } catch {
                // ignore
            }
        }

        return {
            dockerAvailable,
            host: {
                totalMb,
                freeMb,
                usedMb: Math.max(0, totalMb - freeMb),
                cpus: os.cpus().length,
                hasGpu,
            },
            nextFreePort,
            presets: REDROID_PRESETS,
        };
    });

    fastify.get("/instances", async (_req, reply) => {
        if (!isDockerAvailable()) {
            return reply.status(503).send({
                error: "Docker socket (/var/run/docker.sock) is not mounted into android-manager container.",
            });
        }
        try {
            const instances = await listRedroidInstances();
            return { success: true, instances };
        } catch (error) {
            fastify.log.error(error, "Failed to list Redroid instances");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to list instances" });
        }
    });

    fastify.get("/jobs/:jobId", async (req: FastifyRequest<{ Params: { jobId: string } }>, reply) => {
        const job = createJobs.get(req.params.jobId);
        if (!job) {
            return reply.status(404).send({ error: "Job not found" });
        }
        return job;
    });

    fastify.post("/instances", {
        schema: {
            body: {
                type: "object",
                required: ["name", "image"],
                properties: {
                    name: { type: "string", minLength: 2, maxLength: 48 },
                    image: { type: "string", minLength: 3, maxLength: 200 },
                    adbPort: { type: "integer", minimum: 5555, maximum: 5999 },
                    width: { type: "integer", minimum: 360, maximum: 3840 },
                    height: { type: "integer", minimum: 360, maximum: 3840 },
                    dpi: { type: "integer", minimum: 120, maximum: 640 },
                    fps: { type: "integer", minimum: 15, maximum: 120 },
                    gpuMode: { type: "string", enum: ["host", "guest"] },
                    memoryMb: { type: "integer", minimum: 0, maximum: 32768 },
                    cpus: { type: "number", minimum: 0, maximum: 32 },
                    unroot: { type: "boolean" },
                },
            },
        },
    }, async (req: FastifyRequest<{
        Body: {
            name: string;
            image: string;
            adbPort?: number;
            width?: number;
            height?: number;
            dpi?: number;
            fps?: number;
            gpuMode?: "host" | "guest";
            memoryMb?: number;
            cpus?: number;
            unroot?: boolean;
        };
    }>, reply) => {
        if (!isDockerAvailable()) {
            return reply.status(503).send({ error: "Docker socket not available" });
        }

        const safeName = req.body.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
        if (!safeName || safeName.length < 2) {
            return reply.status(400).send({ error: "Invalid instance name (use letters, numbers, - or _)" });
        }
        const image = req.body.image.trim();
        if (!/^[a-zA-Z0-9._/:@-]+$/.test(image)) {
            return reply.status(400).send({ error: "Invalid Docker image name" });
        }

        const existing = await listRedroidInstances();
        if (existing.some((i) => i.name.toLowerCase() === safeName)) {
            return reply.status(409).send({ error: `Instance "${safeName}" already exists` });
        }

        const usedPorts = new Set(existing.map((i) => i.adbPort).filter((p): p is number => typeof p === "number"));
        const adbPort = req.body.adbPort ?? pickNextFreeAdbPort(usedPorts);
        if (usedPorts.has(adbPort)) {
            return reply.status(409).send({ error: `ADB port ${adbPort} is already in use by another instance` });
        }

        const width = req.body.width ?? 720;
        const height = req.body.height ?? 1280;
        const dpi = req.body.dpi ?? 320;
        const fps = req.body.fps ?? 60;
        const gpuMode = req.body.gpuMode ?? (fsSync.existsSync("/dev/dri/renderD128") ? "host" : "guest");
        const memoryMb = req.body.memoryMb ?? 0;
        const cpus = req.body.cpus ?? 0;
        const unroot = req.body.unroot ?? true;

        const jobId = crypto.randomUUID();
        const job: RedroidCreateJob = {
            id: jobId,
            name: safeName,
            image,
            adbPort,
            status: "queued",
            message: "Đang chuẩn bị khởi tạo...",
            createdAt: new Date().toISOString(),
        };
        createJobs.set(jobId, job);

        // Keep map bounded
        if (createJobs.size > 30) {
            const oldest = createJobs.keys().next().value;
            if (oldest) createJobs.delete(oldest);
        }

        void (async () => {
            try {
                // 1. Pull image if missing
                const inspectImg = await dockerRequest("GET", `/images/${encodeURIComponent(image)}/json`);
                if (inspectImg.status === 404) {
                    job.status = "pulling";
                    job.message = `Đang tải image ${image}...`;
                    await dockerPullImage(image, (progressMsg) => {
                        job.message = progressMsg;
                    });
                }

                // 2. Ensure data directory exists on host mount if available
                const hostBindPath = path.posix.join(HOST_DATA_DIR, safeName);
                const containerDataPath = path.join(CONTAINER_DATA_DIR, safeName);
                await fs.mkdir(containerDataPath, { recursive: true }).catch(() => undefined);

                // 3. Create container
                job.status = "creating";
                job.message = `Đang tạo container ${safeName}...`;
                const devices: Array<{ PathOnHost: string; PathInContainer: string; CgroupPermissions: string }> = [];
                if (gpuMode === "host" && fsSync.existsSync("/dev/dri")) {
                    devices.push({
                        PathOnHost: "/dev/dri",
                        PathInContainer: "/dev/dri",
                        CgroupPermissions: "rwm",
                    });
                }

                const createBody = {
                    Image: image,
                    Labels: {
                        "amc.managed": "redroid",
                        "amc.instance": safeName,
                    },
                    ExposedPorts: { "5555/tcp": {} },
                    Cmd: [
                        `androidboot.redroid_gpu_mode=${gpuMode}`,
                        `androidboot.redroid_width=${width}`,
                        `androidboot.redroid_height=${height}`,
                        `androidboot.redroid_dpi=${dpi}`,
                        `androidboot.redroid_fps=${fps}`,
                        "androidboot.use_memfd=true",
                    ],
                    HostConfig: {
                        Privileged: true,
                        ShmSize: 2 * 1024 * 1024 * 1024,
                        Binds: [`${hostBindPath}:/data`],
                        Devices: devices,
                        PortBindings: {
                            "5555/tcp": [{ HostIp: "0.0.0.0", HostPort: String(adbPort) }],
                        },
                        RestartPolicy: { Name: "unless-stopped" },
                        ...(memoryMb > 0 ? { Memory: memoryMb * 1024 * 1024 } : {}),
                        ...(cpus > 0 ? { NanoCpus: Math.round(cpus * 1e9) } : {}),
                    },
                };

                const createRes = await dockerRequest<{ Id?: string; message?: string }>(
                    "POST",
                    `/containers/create?name=${encodeURIComponent(safeName)}`,
                    createBody,
                );
                if (createRes.status >= 400 || !createRes.data.Id) {
                    throw new Error(createRes.data.message || `Container create failed (HTTP ${createRes.status})`);
                }
                job.containerId = createRes.data.Id;

                // 4. Start container
                job.status = "starting";
                job.message = `Đang khởi động ${safeName}...`;
                const startRes = await dockerRequest<{ message?: string }>("POST", `/containers/${createRes.data.Id}/start`);
                if (startRes.status >= 400 && startRes.status !== 304) {
                    throw new Error(startRes.data.message || `Container start failed (HTTP ${startRes.status})`);
                }

                // 4b. Post-start image hygiene: fix broken Houdini libnb.so symlink (erstt/redroid bug) and optional unroot
                const isHoudiniImage = image.toLowerCase().includes("houdini");
                if (isHoudiniImage || unroot) {
                    const fixParts: string[] = [];
                    if (isHoudiniImage) {
                        fixParts.push(
                            'NEED_RESTART=0',
                            'if [ -f /system/lib64/libhoudini.so ] && [ "$(readlink /system/lib64/libnb.so 2>/dev/null)" != "libhoudini.so" ]; then ln -sf libhoudini.so /system/lib64/libnb.so; NEED_RESTART=1; fi',
                            'if [ -f /system/lib/libhoudini.so ] && [ "$(readlink /system/lib/libnb.so 2>/dev/null)" != "libhoudini.so" ]; then ln -sf libhoudini.so /system/lib/libnb.so; NEED_RESTART=1; fi',
                        );
                    } else {
                        fixParts.push('NEED_RESTART=0');
                    }
                    if (unroot) {
                        fixParts.push('rm -f /system/xbin/su /system/bin/su 2>/dev/null || true');
                    }
                    fixParts.push('echo "NEED_RESTART=$NEED_RESTART"');

                    try {
                        const execCreate = await dockerRequest<{ Id?: string }>(
                            "POST",
                            `/containers/${createRes.data.Id}/exec`,
                            {
                                AttachStdout: true,
                                AttachStderr: true,
                                Cmd: ["/system/bin/sh", "-c", fixParts.join("; ")],
                            },
                            15_000,
                        );
                        if (execCreate.status < 400 && execCreate.data.Id) {
                            const execStart = await dockerRequest<string>(
                                "POST",
                                `/exec/${execCreate.data.Id}/start`,
                                { Detach: false, Tty: false },
                                15_000,
                            );
                            if (typeof execStart.data === "string" && execStart.data.includes("NEED_RESTART=1")) {
                                job.message = `Đang áp dụng Intel libhoudini.so và khởi động lại ${safeName}...`;
                                await dockerRequest("POST", `/containers/${createRes.data.Id}/restart?t=10`, undefined, 30_000);
                            }
                        }
                    } catch (fixErr) {
                        fastify.log.warn({ fixErr, safeName }, "Post-start Redroid patch warning");
                    }
                }

                // 5. Connect ADB automatically
                job.status = "connecting";
                job.message = `Đang kết nối ADB cổng ${adbPort}...`;
                await adbConnectPort(adbPort);

                job.adbSerial = computeAdbSerial(adbPort) ?? undefined;
                job.status = "completed";
                job.message = `Đã khởi chạy ${safeName} thành công!`;
                job.finishedAt = new Date().toISOString();
            } catch (error) {
                fastify.log.error({ error, safeName, image }, "Failed to create Redroid instance");
                job.status = "failed";
                job.message = error instanceof Error ? error.message : "Failed to create Redroid instance";
                job.finishedAt = new Date().toISOString();
            }
        })();

        return reply.status(202).send({
            success: true,
            jobId,
            name: safeName,
            adbPort,
        });
    });

    const resolveRedroidContainer = async (idOrName: string) => {
        const instances = await listRedroidInstances();
        return instances.find((i) => i.id === idOrName || i.shortId === idOrName || i.name === idOrName) ?? null;
    };

    fastify.post("/instances/:id/start", async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
        const target = await resolveRedroidContainer(decodeURIComponent(req.params.id));
        if (!target) return reply.status(404).send({ error: "Redroid instance not found" });
        const res = await dockerRequest<{ message?: string }>("POST", `/containers/${target.id}/start`);
        if (res.status >= 400 && res.status !== 304) {
            return reply.status(500).send({ error: res.data.message || "Failed to start container" });
        }
        await adbConnectPort(target.adbPort);
        return { success: true, id: target.id, name: target.name, adbSerial: target.adbSerial };
    });

    fastify.post("/instances/:id/stop", async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
        const target = await resolveRedroidContainer(decodeURIComponent(req.params.id));
        if (!target) return reply.status(404).send({ error: "Redroid instance not found" });
        await adbDisconnectPort(target.adbPort);
        const res = await dockerRequest<{ message?: string }>("POST", `/containers/${target.id}/stop?t=10`);
        if (res.status >= 400 && res.status !== 304) {
            return reply.status(500).send({ error: res.data.message || "Failed to stop container" });
        }
        return { success: true, id: target.id, name: target.name };
    });

    fastify.post("/instances/:id/restart", async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
        const target = await resolveRedroidContainer(decodeURIComponent(req.params.id));
        if (!target) return reply.status(404).send({ error: "Redroid instance not found" });
        await adbDisconnectPort(target.adbPort);
        const res = await dockerRequest<{ message?: string }>("POST", `/containers/${target.id}/restart?t=10`);
        if (res.status >= 400) {
            return reply.status(500).send({ error: res.data.message || "Failed to restart container" });
        }
        await adbConnectPort(target.adbPort);
        return { success: true, id: target.id, name: target.name, adbSerial: target.adbSerial };
    });

    fastify.get("/instances/:id/logs", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { tail?: string } }>, reply) => {
        const target = await resolveRedroidContainer(decodeURIComponent(req.params.id));
        if (!target) return reply.status(404).send({ error: "Redroid instance not found" });
        const tail = Math.min(500, Math.max(10, Number.parseInt(req.query.tail || "100", 10) || 100));

        const rawLogs = await new Promise<Buffer>((resolve, reject) => {
            const r = http.request(
                {
                    socketPath: DOCKER_SOCKET,
                    path: `/containers/${target.id}/logs?stdout=1&stderr=1&tail=${tail}`,
                    method: "GET",
                    timeout: 15_000,
                },
                (res) => {
                    const chunks: Buffer[] = [];
                    res.on("data", (c: Buffer) => chunks.push(c));
                    res.on("end", () => resolve(Buffer.concat(chunks)));
                },
            );
            r.on("timeout", () => r.destroy(new Error("Docker logs request timed out")));
            r.on("error", reject);
            r.end();
        });

        return {
            success: true,
            id: target.id,
            name: target.name,
            logs: stripDockerLogHeaders(rawLogs),
        };
    });

    fastify.post("/instances/:id/rename", {
        schema: {
            body: {
                type: "object",
                required: ["name"],
                properties: {
                    name: { type: "string", minLength: 2, maxLength: 48 },
                },
            },
        },
    }, async (req: FastifyRequest<{ Params: { id: string }; Body: { name: string } }>, reply) => {
        const target = await resolveRedroidContainer(decodeURIComponent(req.params.id));
        if (!target) return reply.status(404).send({ error: "Redroid instance not found" });

        const safeName = req.body.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
        if (!safeName || safeName.length < 2) {
            return reply.status(400).send({ error: "Tên container chỉ dùng chữ không dấu, số, - hoặc _ (tối thiểu 2 ký tự)" });
        }
        if (safeName === target.name) {
            return { success: true, id: target.id, name: safeName };
        }

        const res = await dockerRequest<{ message?: string }>(
            "POST",
            `/containers/${target.id}/rename?name=${encodeURIComponent(safeName)}`,
        );
        if (res.status >= 400) {
            return reply.status(res.status === 409 ? 409 : 500).send({
                error: res.data.message || `Không đổi được tên container (HTTP ${res.status})`,
            });
        }
        return { success: true, id: target.id, name: safeName };
    });

    fastify.delete("/instances/:id", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { wipeData?: string } }>, reply) => {
        const target = await resolveRedroidContainer(decodeURIComponent(req.params.id));
        if (!target) return reply.status(404).send({ error: "Redroid instance not found" });

        await adbDisconnectPort(target.adbPort);
        const res = await dockerRequest<{ message?: string }>("DELETE", `/containers/${target.id}?force=true`);
        if (res.status >= 400) {
            return reply.status(500).send({ error: res.data.message || "Failed to remove container" });
        }

        let wipedData = false;
        if (req.query.wipeData === "true" && target.managed) {
            const targetDataDir = path.join(CONTAINER_DATA_DIR, target.name);
            const resolvedRoot = path.resolve(CONTAINER_DATA_DIR);
            const resolvedTarget = path.resolve(targetDataDir);
            if (resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
                await fs.rm(resolvedTarget, { recursive: true, force: true }).catch(() => undefined);
                wipedData = true;
            }
        }

        return { success: true, id: target.id, name: target.name, wipedData };
    });
}
