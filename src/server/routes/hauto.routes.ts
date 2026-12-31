/**
 * Proxy routes forwarding /api/hauto/* to the local hauto-engine Python OpenCV service
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const HAUTO_ENGINE_URL = (process.env.HAUTO_ENGINE_URL || "http://127.0.0.1:8095").replace(/\/+$/, "");

async function proxyToHauto(req: FastifyRequest, reply: FastifyReply, subPath: string) {
    const rawUrl = req.raw.url || "";
    const qIdx = rawUrl.indexOf("?");
    const query = qIdx >= 0 ? rawUrl.slice(qIdx) : "";
    const targetUrl = `${HAUTO_ENGINE_URL}/${subPath.replace(/^\/+/, "")}${query}`;

    const method = req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && req.body !== undefined && req.body !== null;

    try {
        const res = await fetch(targetUrl, {
            method,
            headers: hasBody ? { "Content-Type": "application/json" } : undefined,
            body: hasBody ? JSON.stringify(req.body) : undefined,
            signal: AbortSignal.timeout(30_000),
        });

        const text = await res.text();
        const ct = res.headers.get("content-type") || "application/json; charset=utf-8";
        reply.header("Content-Type", ct);
        return reply.status(res.status).send(text);
    } catch (error) {
        req.log.error({ error, targetUrl }, "Failed to reach hauto-engine");
        return reply.status(503).send({
            success: false,
            error: "H-Auto Engine (hauto-engine) hiện chưa sẵn sàng hoặc đang khởi động.",
        });
    }
}

export async function hautoRoutes(fastify: FastifyInstance) {
    fastify.all("/*", async (req: FastifyRequest<{ Params: { "*": string } }>, reply) => {
        const wildcard = req.params["*"] || "";
        return proxyToHauto(req, reply, wildcard);
    });
}
