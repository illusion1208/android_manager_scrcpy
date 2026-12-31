/**
 * Device Tools Routes: App Manager & File Manager over ADB
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../config.js";

const execFileAsync = promisify(execFile);

const PROTECTED_PATHS = new Set([
    "/",
    "/sdcard",
    "/storage",
    "/storage/emulated",
    "/storage/emulated/0",
    "/storage/self",
    "/storage/self/primary",
    "/system",
    "/vendor",
    "/product",
    "/apex",
    "/data",
    "/data/data",
    "/proc",
    "/sys",
    "/dev",
]);

function isValidSerial(serial: string): boolean {
    return Boolean(serial) && !serial.startsWith("-") && /^[A-Za-z0-9._:@-]+$/.test(serial);
}

function isValidPackageName(pkg: string): boolean {
    return /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/.test(pkg);
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function normalizeAndroidPath(rawPath: string | undefined): string {
    const trimmed = (rawPath || "/sdcard").trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
        throw new Error("Invalid path");
    }
    const normalized = path.posix.normalize(trimmed.startsWith("/") ? trimmed : `/sdcard/${trimmed}`);
    return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

export async function deviceToolsRoutes(fastify: FastifyInstance) {
    const adbServerArgs = ["-H", config.adb.host, "-P", String(config.adb.port)];

    const runAdb = async (serial: string, args: string[], timeoutMs = 30_000): Promise<string> => {
        const { stdout, stderr } = await execFileAsync("adb", [...adbServerArgs, "-s", serial, ...args], {
            timeout: timeoutMs,
            maxBuffer: 16 * 1024 * 1024,
        });
        return `${stdout}${stderr ? `\n${stderr}` : ""}`.trim();
    };

    const ensureConnectedIfTcp = async (serial: string) => {
        if (/^[^/]+:\d+$/.test(serial)) {
            try {
                const { stdout } = await execFileAsync("adb", [...adbServerArgs, "-s", serial, "get-state"], { timeout: 4000 });
                if (!stdout.includes("device")) {
                    await execFileAsync("adb", [...adbServerArgs, "connect", serial], { timeout: 10000 });
                }
            } catch {
                await execFileAsync("adb", [...adbServerArgs, "connect", serial], { timeout: 10000 }).catch(() => undefined);
            }
        }
    };

    // ==================== APP MANAGER ====================

    fastify.get("/device/:serial/apps", {
        schema: {
            params: {
                type: "object",
                required: ["serial"],
                properties: { serial: { type: "string" } },
            },
            querystring: {
                type: "object",
                properties: {
                    type: { type: "string", enum: ["user", "all"] },
                },
            },
        },
    }, async (req: FastifyRequest<{ Params: { serial: string }; Querystring: { type?: "user" | "all" } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        if (!isValidSerial(serial)) {
            return reply.status(400).send({ error: "Invalid device serial" });
        }

        const listType = req.query.type === "all" ? "all" : "user";
        try {
            await ensureConnectedIfTcp(serial);
            const pmFlag = listType === "all" ? "-f" : "-3 -f";
            const script = [
                `pm list packages ${pmFlag} 2>/dev/null`,
                `echo "__AMC_PS__"`,
                `ps -A -o NAME 2>/dev/null || ps -A 2>/dev/null || true`,
            ].join("; ");

            const raw = await runAdb(serial, ["shell", script], 20_000);
            const [pkgSection = "", psSection = ""] = raw.split("__AMC_PS__");

            const runningProcesses = new Set<string>();
            for (const line of psSection.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                const tokens = trimmed.split(/\s+/);
                const procName = tokens[tokens.length - 1] ?? "";
                const basePkg = procName.split(":")[0];
                if (basePkg.includes(".")) {
                    runningProcesses.add(basePkg);
                }
            }

            const apps: Array<{
                packageName: string;
                apkPath: string;
                isSystem: boolean;
                running: boolean;
            }> = [];

            for (const line of pkgSection.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("package:")) continue;
                const body = trimmed.slice("package:".length);
                const eqIdx = body.lastIndexOf("=");
                if (eqIdx <= 0) continue;
                const apkPath = body.slice(0, eqIdx).trim();
                const packageName = body.slice(eqIdx + 1).trim();
                if (!packageName) continue;
                const isSystem = apkPath.startsWith("/system") || apkPath.startsWith("/vendor") || apkPath.startsWith("/product") || apkPath.startsWith("/apex");
                apps.push({
                    packageName,
                    apkPath,
                    isSystem,
                    running: runningProcesses.has(packageName),
                });
            }

            apps.sort((a, b) => {
                if (a.running !== b.running) return a.running ? -1 : 1;
                return a.packageName.localeCompare(b.packageName);
            });

            return { success: true, serial, type: listType, apps };
        } catch (error) {
            req.log.error({ error, serial }, "Failed to list apps");
            return reply.status(500).send({
                error: error instanceof Error ? error.message : "Failed to list apps",
            });
        }
    });

    fastify.post("/device/:serial/apps/:pkg/launch", async (req: FastifyRequest<{ Params: { serial: string; pkg: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        const pkg = decodeURIComponent(req.params.pkg).trim();
        if (!isValidSerial(serial) || !isValidPackageName(pkg)) {
            return reply.status(400).send({ error: "Invalid serial or package name" });
        }

        try {
            await ensureConnectedIfTcp(serial);
            const quotedPkg = shellQuote(pkg);
            const launchCmd = `act=$(cmd package resolve-activity --brief ${quotedPkg} 2>/dev/null | tail -n 1); if echo "$act" | grep -q '/'; then am start -n "$act"; else monkey -p ${quotedPkg} -c android.intent.category.LAUNCHER 1; fi`;
            const output = await runAdb(serial, ["shell", launchCmd], 15_000);
            return { success: true, packageName: pkg, output };
        } catch (error) {
            req.log.error({ error, serial, pkg }, "Failed to launch app");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to launch app" });
        }
    });

    fastify.post("/device/:serial/apps/:pkg/force-stop", async (req: FastifyRequest<{ Params: { serial: string; pkg: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        const pkg = decodeURIComponent(req.params.pkg).trim();
        if (!isValidSerial(serial) || !isValidPackageName(pkg)) {
            return reply.status(400).send({ error: "Invalid serial or package name" });
        }

        try {
            await ensureConnectedIfTcp(serial);
            const output = await runAdb(serial, ["shell", "am", "force-stop", pkg], 15_000);
            return { success: true, packageName: pkg, output };
        } catch (error) {
            req.log.error({ error, serial, pkg }, "Failed to force-stop app");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to force-stop app" });
        }
    });

    fastify.post("/device/:serial/apps/:pkg/clear-data", async (req: FastifyRequest<{ Params: { serial: string; pkg: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        const pkg = decodeURIComponent(req.params.pkg).trim();
        if (!isValidSerial(serial) || !isValidPackageName(pkg)) {
            return reply.status(400).send({ error: "Invalid serial or package name" });
        }

        try {
            await ensureConnectedIfTcp(serial);
            const output = await runAdb(serial, ["shell", "pm", "clear", pkg], 20_000);
            if (!output.toLowerCase().includes("success")) {
                return reply.status(400).send({ error: output || "Clear data failed" });
            }
            return { success: true, packageName: pkg, output };
        } catch (error) {
            req.log.error({ error, serial, pkg }, "Failed to clear app data");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to clear app data" });
        }
    });

    fastify.delete("/device/:serial/apps/:pkg", async (req: FastifyRequest<{ Params: { serial: string; pkg: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        const pkg = decodeURIComponent(req.params.pkg).trim();
        if (!isValidSerial(serial) || !isValidPackageName(pkg)) {
            return reply.status(400).send({ error: "Invalid serial or package name" });
        }

        try {
            await ensureConnectedIfTcp(serial);
            const output = await runAdb(serial, ["uninstall", pkg], 30_000);
            if (/failure/i.test(output)) {
                return reply.status(400).send({ error: output });
            }
            return { success: true, packageName: pkg, output };
        } catch (error) {
            req.log.error({ error, serial, pkg }, "Failed to uninstall app");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to uninstall app" });
        }
    });

    // ==================== FILE MANAGER ====================

    fastify.get("/device/:serial/files", async (req: FastifyRequest<{ Params: { serial: string }; Querystring: { path?: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        if (!isValidSerial(serial)) {
            return reply.status(400).send({ error: "Invalid device serial" });
        }

        let targetPath: string;
        try {
            targetPath = normalizeAndroidPath(req.query.path);
        } catch {
            return reply.status(400).send({ error: "Invalid directory path" });
        }

        try {
            await ensureConnectedIfTcp(serial);
            const quotedDir = shellQuote(targetPath);
            const listScript = [
                `cd ${quotedDir} 2>/dev/null || { echo "__AMC_ERR__Directory not found or permission denied"; exit 0; }`,
                `for f in * .*; do`,
                `  [ "$f" = "." ] || [ "$f" = ".." ] && continue`,
                `  [ -e "$f" ] || [ -L "$f" ] || continue`,
                `  t="file"; [ -d "$f" ] && t="dir"`,
                `  s=$(stat -L -c "%s" "$f" 2>/dev/null || stat -c "%s" "$f" 2>/dev/null || echo 0)`,
                `  m=$(stat -L -c "%Y" "$f" 2>/dev/null || stat -c "%Y" "$f" 2>/dev/null || echo 0)`,
                `  printf "%s\\t%s\\t%s\\t%s\\n" "$t" "$s" "$m" "$f"`,
                `done`,
            ].join("\n");

            const raw = await runAdb(serial, ["shell", listScript], 20_000);
            if (raw.startsWith("__AMC_ERR__")) {
                return reply.status(404).send({ error: raw.slice("__AMC_ERR__".length).trim() });
            }

            const entries: Array<{
                name: string;
                path: string;
                isDir: boolean;
                size: number;
                modifiedAt: string | null;
            }> = [];

            for (const line of raw.split(/\r?\n/)) {
                if (!line.trim()) continue;
                const parts = line.split("\t");
                if (parts.length < 4) continue;
                const [kind, sizeStr, mtimeStr, ...nameParts] = parts;
                const name = nameParts.join("\t");
                if (!name) continue;
                const size = Number.parseInt(sizeStr, 10) || 0;
                const mtimeSec = Number.parseInt(mtimeStr, 10) || 0;
                const fullPath = targetPath === "/" ? `/${name}` : `${targetPath}/${name}`;
                entries.push({
                    name,
                    path: fullPath,
                    isDir: kind === "dir",
                    size,
                    modifiedAt: mtimeSec > 0 ? new Date(mtimeSec * 1000).toISOString() : null,
                });
            }

            entries.sort((a, b) => {
                if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
                return a.name.localeCompare(b.name);
            });

            const parent = targetPath === "/" ? null : (path.posix.dirname(targetPath) || "/");
            return { success: true, serial, path: targetPath, parent, entries };
        } catch (error) {
            req.log.error({ error, serial, targetPath }, "Failed to list files");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to list files" });
        }
    });

    fastify.get("/device/:serial/files/download", async (req: FastifyRequest<{ Params: { serial: string }; Querystring: { path?: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        if (!isValidSerial(serial)) {
            return reply.status(400).send({ error: "Invalid device serial" });
        }

        let targetPath: string;
        try {
            targetPath = normalizeAndroidPath(req.query.path);
        } catch {
            return reply.status(400).send({ error: "Invalid file path" });
        }

        try {
            await ensureConnectedIfTcp(serial);
            const check = await runAdb(serial, ["shell", `[ -f ${shellQuote(targetPath)} ] && echo OK || echo MISSING`], 10_000);
            if (!check.includes("OK")) {
                return reply.status(404).send({ error: "File not found on device" });
            }

            const fileName = path.posix.basename(targetPath).replace(/["\\\r\n]/g, "_") || "download.bin";
            const child = spawn("adb", [...adbServerArgs, "-s", serial, "exec-out", `cat ${shellQuote(targetPath)}`], {
                stdio: ["ignore", "pipe", "pipe"],
            });
            child.stderr.resume();

            req.raw.on("close", () => {
                if (!child.killed) {
                    child.kill("SIGTERM");
                }
            });

            reply.header("Content-Type", "application/octet-stream");
            reply.header("Content-Disposition", `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
            return reply.send(child.stdout);
        } catch (error) {
            req.log.error({ error, serial, targetPath }, "Failed to download file");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to download file" });
        }
    });

    fastify.post("/device/:serial/files/upload", {
        bodyLimit: 10 * 1024 * 1024 * 1024,
    }, async (req: FastifyRequest<{ Params: { serial: string }; Querystring: { dir?: string; filename?: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        if (!isValidSerial(serial)) {
            return reply.status(400).send({ error: "Invalid device serial" });
        }

        let targetDir: string;
        try {
            targetDir = normalizeAndroidPath(req.query.dir || "/sdcard/Download");
        } catch {
            return reply.status(400).send({ error: "Invalid target directory" });
        }

        const rawName = (req.query.filename || "upload.bin").trim();
        const safeName = path.posix.basename(rawName).replace(/[\0\r\n/\\]/g, "_") || "upload.bin";
        const tmpDir = path.join(os.tmpdir(), `amc-push-${crypto.randomUUID()}`);
        await fs.mkdir(tmpDir, { recursive: true });
        const tmpFile = path.join(tmpDir, safeName);

        try {
            const payloadStream = req.body as NodeJS.ReadableStream;
            if (!payloadStream || typeof (payloadStream as { pipe?: unknown }).pipe !== "function") {
                return reply.status(400).send({ error: "Expected application/octet-stream upload" });
            }

            await pipeline(payloadStream, fsSync.createWriteStream(tmpFile));
            const stat = await fs.stat(tmpFile);
            await ensureConnectedIfTcp(serial);

            await runAdb(serial, ["shell", `mkdir -p ${shellQuote(targetDir)}`], 15_000);
            const remotePath = targetDir === "/" ? `/${safeName}` : `${targetDir}/${safeName}`;
            const output = await runAdb(serial, ["push", tmpFile, remotePath], 600_000);

            // Trigger media scanner for media files so they appear in Gallery immediately
            if (/\.(png|jpe?g|webp|gif|mp4|mkv|mp3|wav|ogg|m4a)$/i.test(safeName)) {
                await runAdb(
                    serial,
                    ["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", `file://${remotePath}`],
                    10_000,
                ).catch(() => undefined);
            }

            return {
                success: true,
                serial,
                path: remotePath,
                filename: safeName,
                sizeBytes: stat.size,
                output,
            };
        } catch (error) {
            req.log.error({ error, serial, targetDir, safeName }, "File upload failed");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "File upload failed" });
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
    });

    fastify.post("/device/:serial/files/mkdir", {
        schema: {
            body: {
                type: "object",
                required: ["path"],
                properties: { path: { type: "string", minLength: 2 } },
            },
        },
    }, async (req: FastifyRequest<{ Params: { serial: string }; Body: { path: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        if (!isValidSerial(serial)) {
            return reply.status(400).send({ error: "Invalid device serial" });
        }

        let targetPath: string;
        try {
            targetPath = normalizeAndroidPath(req.body.path);
        } catch {
            return reply.status(400).send({ error: "Invalid directory path" });
        }

        try {
            await ensureConnectedIfTcp(serial);
            await runAdb(serial, ["shell", `mkdir -p ${shellQuote(targetPath)}`], 15_000);
            return { success: true, path: targetPath };
        } catch (error) {
            req.log.error({ error, serial, targetPath }, "Failed to create folder");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to create folder" });
        }
    });

    fastify.delete("/device/:serial/files", async (req: FastifyRequest<{ Params: { serial: string }; Querystring: { path?: string } }>, reply) => {
        const serial = decodeURIComponent(req.params.serial).trim();
        if (!isValidSerial(serial)) {
            return reply.status(400).send({ error: "Invalid device serial" });
        }

        let targetPath: string;
        try {
            targetPath = normalizeAndroidPath(req.query.path);
        } catch {
            return reply.status(400).send({ error: "Invalid file path" });
        }

        if (PROTECTED_PATHS.has(targetPath)) {
            return reply.status(403).send({ error: `Refusing to delete protected system path: ${targetPath}` });
        }

        try {
            await ensureConnectedIfTcp(serial);
            await runAdb(serial, ["shell", `rm -rf ${shellQuote(targetPath)}`], 30_000);
            return { success: true, path: targetPath };
        } catch (error) {
            req.log.error({ error, serial, targetPath }, "Failed to delete file");
            return reply.status(500).send({ error: error instanceof Error ? error.message : "Failed to delete file" });
        }
    });
}
