import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
    AlertCircle,
    Bot,
    ExternalLink,
    Pause,
    Play,
    RefreshCw,
    ScanEye,
    Square,
    X,
} from "lucide-react";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { readPref, writePref } from "../lib/preferences";

export type HautoRunLog = {
    time: string;
    level: string;
    message: string;
};

export type HautoTaskOutcome = {
    name: string;
    succeeded: boolean;
    reason?: string;
};

export type HautoRun = {
    serial: string;
    profileName: string;
    workflowName: string;
    state: "running" | "paused" | "completed" | "stopped" | "failed";
    status: string;
    startedAt: string;
    finishedAt?: string | null;
    stopReason?: string;
    counters: Record<string, number>;
    taskOutcomes: HautoTaskOutcome[];
    logs?: HautoRunLog[];
};

type DeviceAutoDrawerProps = {
    serial: string;
    open: boolean;
    onClose: () => void;
    onRunUpdate?: (run: HautoRun | null) => void;
};

export function DeviceAutoDrawer({ serial, open, onClose, onRunUpdate }: DeviceAutoDrawerProps) {
    const navigate = useNavigate();
    const [workflows, setWorkflows] = useState<string[]>([]);
    const [selectedWorkflow, setSelectedWorkflow] = useState<string>(() => {
        const map = readPref<Record<string, string>>("amc.hauto.workflowBySerial", {});
        return map[serial] || "DailyAuto";
    });

    const handleSelectWorkflow = (wf: string) => {
        setSelectedWorkflow(wf);
        const map = readPref<Record<string, string>>("amc.hauto.workflowBySerial", {});
        writePref("amc.hauto.workflowBySerial", { ...map, [serial]: wf });
    };
    const [run, setRun] = useState<HautoRun | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [detectInfo, setDetectInfo] = useState<string | null>(null);
    const [profileName, setProfileName] = useState(serial);
    const pollRef = useRef<number | null>(null);

    const fetchRun = useCallback(async () => {
        try {
            const res = await fetch(`/api/hauto/runs/${encodeURIComponent(serial)}`);
            if (!res.ok) return;
            const data = await res.json() as { success?: boolean; run?: HautoRun | null };
            if (data.success) {
                const nextRun = data.run ?? null;
                setRun(nextRun);
                onRunUpdate?.(nextRun);
            }
        } catch {
            // ignore transient polling errors
        }
    }, [serial, onRunUpdate]);

    useEffect(() => {
        if (!open) return;
        setError(null);
        setDetectInfo(null);

        void (async () => {
            try {
                const [wfRes, aliasRes, redroidRes] = await Promise.all([
                    fetch("/api/hauto/workflows"),
                    fetch("/api/devices/aliases"),
                    fetch("/api/redroid/instances"),
                ]);
                if (wfRes.ok) {
                    const wfData = await wfRes.json() as { workflows?: Array<{ name: string }> };
                    const names = (wfData.workflows ?? []).map((w) => w.name);
                    setWorkflows(names);
                    if (names.length > 0 && !names.includes(selectedWorkflow)) {
                        setSelectedWorkflow(names.includes("DailyAuto") ? "DailyAuto" : names[0]);
                    }
                }
                let resolvedName = serial;
                if (redroidRes.ok) {
                    const rData = await redroidRes.json() as { instances?: Array<{ name: string; adbSerial?: string | null }> };
                    const inst = (rData.instances ?? []).find((i) => i.adbSerial === serial);
                    if (inst?.name) resolvedName = inst.name;
                }
                if (aliasRes.ok) {
                    const aData = await aliasRes.json() as { aliases?: Record<string, string> };
                    if (aData.aliases?.[serial]) resolvedName = aData.aliases[serial];
                }
                setProfileName(resolvedName);
            } catch {
                // ignore
            }
        })();

        void fetchRun();
        pollRef.current = window.setInterval(() => {
            void fetchRun();
        }, 1500);
        return () => {
            if (pollRef.current !== null) {
                window.clearInterval(pollRef.current);
                pollRef.current = null;
            }
        };
    }, [open, serial, fetchRun, selectedWorkflow]);

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [open, onClose]);

    const handleStart = async () => {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch("/api/hauto/runs/start", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    serial,
                    workflow: selectedWorkflow,
                    profileName,
                }),
            });
            const data = await res.json().catch(() => null) as { success?: boolean; run?: HautoRun; detail?: string; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.detail || data?.error || `Không thể khởi chạy (HTTP ${res.status})`);
            }
            const nextRun = data.run ?? null;
            setRun(nextRun);
            onRunUpdate?.(nextRun);
        } catch (err) {
            setError(err instanceof Error ? err.message : "Khởi chạy thất bại");
        } finally {
            setBusy(false);
        }
    };

    const handleAction = async (action: "pause" | "resume" | "stop") => {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/hauto/runs/${encodeURIComponent(serial)}/${action}`, { method: "POST" });
            const data = await res.json().catch(() => null) as { run?: HautoRun | null } | null;
            if (data?.run !== undefined) {
                setRun(data.run);
                onRunUpdate?.(data.run);
            }
            await fetchRun();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Thao tác thất bại");
        } finally {
            setBusy(false);
        }
    };

    const handleDetect = async () => {
        setDetectInfo("Đang chụp & nhận diện màn hình...");
        try {
            const res = await fetch(`/api/hauto/detect/${encodeURIComponent(serial)}`);
            const data = await res.json().catch(() => null) as {
                success?: boolean;
                width?: number;
                height?: number;
                screen?: string;
                arenaFlagsZero?: boolean;
                detail?: string;
            } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.detail || `HTTP ${res.status}`);
            }
            setDetectInfo(
                `Màn hình: ${data.screen} (${data.width}×${data.height})${data.screen === "Lobby" ? ` • Cờ Arena 0/5: ${data.arenaFlagsZero ? "Có" : "Còn cờ"}` : ""}`,
            );
        } catch (err) {
            setDetectInfo(`Lỗi nhận diện: ${err instanceof Error ? err.message : String(err)}`);
        }
    };

    if (!open) return null;

    const isActive = run?.state === "running" || run?.state === "paused";
    const counterEntries = Object.entries(run?.counters ?? {}).filter(([k]) => !k.startsWith("arena_team"));

    return (
        <div
            className="fixed inset-0 z-[9990] flex justify-end bg-black/50 backdrop-blur-xs"
            onClick={onClose}
        >
            <div
                className="flex h-full w-full max-w-md flex-col border-l bg-background shadow-2xl"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
                    <div className="flex items-center gap-2 min-w-0">
                        <Bot className="h-4 w-4 text-indigo-500 shrink-0" />
                        <div className="min-w-0">
                            <div className="text-sm font-semibold truncate">Epic 7 Auto (H-Auto)</div>
                            <div className="text-[11px] text-muted-foreground truncate">{profileName} · {serial}</div>
                        </div>
                    </div>
                    <div className="flex items-center gap-1">
                        <Button
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => navigate("/automation")}
                        >
                            <ExternalLink className="mr-1 h-3 w-3" />
                            Full UI
                        </Button>
                        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={onClose}>
                            <X className="h-4 w-4" />
                        </Button>
                    </div>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-3 p-4 overflow-y-auto">
                    {error && (
                        <div className="flex items-center gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                            <AlertCircle className="h-4 w-4 shrink-0" />
                            <span>{error}</span>
                        </div>
                    )}

                    {/* Workflow selector + Controls */}
                    <div className="rounded-lg border p-3 space-y-2.5">
                        <div className="flex items-center gap-2">
                            <select
                                value={selectedWorkflow}
                                onChange={(e) => handleSelectWorkflow(e.target.value)}
                                disabled={isActive}
                                className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                            >
                                {(workflows.length > 0
                                    ? workflows
                                    : ["DailyAuto", "SecretShop", "SecretShop_Once", "Arena", "Arena_AutoPick", "Skip", "Skipnoauto"]
                                ).map((wf) => (
                                    <option key={wf} value={wf}>{wf}</option>
                                ))}
                            </select>
                            <Button
                                size="icon"
                                variant="outline"
                                className="h-8 w-8 shrink-0"
                                title="Kiểm tra nhận diện màn hình hiện tại"
                                onClick={() => void handleDetect()}
                            >
                                <ScanEye className="h-3.5 w-3.5" />
                            </Button>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                            {!isActive ? (
                                <Button size="sm" className="flex-1 bg-indigo-600 text-white hover:bg-indigo-700" disabled={busy} onClick={() => void handleStart()}>
                                    <Play className="mr-1.5 h-3.5 w-3.5" />
                                    Chạy {selectedWorkflow}
                                </Button>
                            ) : (
                                <>
                                    {run?.state === "running" ? (
                                        <Button size="sm" variant="outline" className="flex-1" disabled={busy} onClick={() => void handleAction("pause")}>
                                            <Pause className="mr-1.5 h-3.5 w-3.5 text-amber-600" />
                                            Tạm dừng
                                        </Button>
                                    ) : (
                                        <Button size="sm" className="flex-1 bg-emerald-600 text-white hover:bg-emerald-700" disabled={busy} onClick={() => void handleAction("resume")}>
                                            <Play className="mr-1.5 h-3.5 w-3.5" />
                                            Tiếp tục
                                        </Button>
                                    )}
                                    <Button size="sm" variant="destructive" disabled={busy} onClick={() => void handleAction("stop")}>
                                        <Square className="mr-1.5 h-3.5 w-3.5" />
                                        Dừng
                                    </Button>
                                </>
                            )}
                            <Button size="icon" variant="outline" className="h-8 w-8" onClick={() => void fetchRun()} title="Làm mới">
                                <RefreshCw className="h-3.5 w-3.5" />
                            </Button>
                        </div>

                        {detectInfo && (
                            <div className="rounded bg-muted/60 px-2.5 py-1.5 text-[11px] font-mono">
                                {detectInfo}
                            </div>
                        )}
                    </div>

                    {/* Live Status & Counters */}
                    {run && (
                        <div className="rounded-lg border p-3 space-y-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold">{run.workflowName}</span>
                                <Badge
                                    variant={run.state === "running" ? "default" : run.state === "failed" ? "destructive" : "secondary"}
                                    className={run.state === "running" ? "bg-emerald-600 text-[10px]" : "text-[10px]"}
                                >
                                    {run.state}
                                </Badge>
                            </div>
                            <p className="text-muted-foreground break-words">{run.status}</p>

                            {counterEntries.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 pt-1">
                                    {counterEntries.map(([k, v]) => (
                                        <span key={k} className="rounded bg-muted px-2 py-0.5 font-mono text-[11px]">
                                            {k}: <strong>{v}</strong>
                                        </span>
                                    ))}
                                </div>
                            )}

                            {run.taskOutcomes.length > 0 && (
                                <div className="flex flex-wrap gap-1 pt-1">
                                    {run.taskOutcomes.map((t) => (
                                        <Badge
                                            key={t.name}
                                            variant="outline"
                                            className={
                                                t.succeeded
                                                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 text-[10px]"
                                                    : "border-destructive/40 bg-destructive/10 text-destructive text-[10px]"
                                            }
                                            title={t.reason || undefined}
                                        >
                                            {t.succeeded ? "✓" : "✗"} {t.name}
                                        </Badge>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}

                    {/* Rolling Logs */}
                    <div className="flex min-h-[200px] flex-1 flex-col rounded-lg border overflow-hidden">
                        <div className="border-b bg-muted/40 px-3 py-1.5 text-[11px] font-medium">
                            Nhật ký thời gian thực
                        </div>
                        <div className="flex-1 overflow-y-auto bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-100 space-y-1">
                            {(run?.logs ?? []).length === 0 ? (
                                <div className="text-zinc-500">Chưa có log cho thiết bị này.</div>
                            ) : (
                                (run?.logs ?? []).slice(-80).map((entry, idx) => (
                                    <div key={idx} className="leading-snug break-words">
                                        <span className="text-zinc-500">[{entry.time}]</span>{" "}
                                        <span
                                            className={
                                                entry.level === "ERROR"
                                                    ? "text-red-400"
                                                    : entry.level === "WARN"
                                                        ? "text-amber-400"
                                                        : "text-emerald-400"
                                            }
                                        >
                                            {entry.level}
                                        </span>{" "}
                                        <span>{entry.message}</span>
                                    </div>
                                ))
                            )}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
