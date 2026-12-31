import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
    AlertCircle,
    ArrowLeft,
    Check,
    CheckCircle2,
    Cpu,
    Folder,
    HardDrive,
    LayoutGrid,
    Monitor,
    Pencil,
    Play,
    Plus,
    RefreshCw,
    RotateCw,
    Server,
    Smartphone,
    Square,
    Terminal,
    Trash2,
    X,
} from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Checkbox } from "../components/ui/checkbox";
import { Spinner } from "../components/ui/spinner";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "../components/ui/dialog";
import { readPref, writePref } from "../lib/preferences";

type RedroidPreset = {
    id: string;
    label: string;
    image: string;
    android: string;
    translator: "libhoudini" | "libndk";
    gapps: boolean;
    note: string;
};

type RedroidStatusResponse = {
    dockerAvailable: boolean;
    host: {
        totalMb: number;
        freeMb: number;
        usedMb: number;
        cpus: number;
        hasGpu: boolean;
    };
    nextFreePort: number;
    presets: RedroidPreset[];
};

type RedroidInstance = {
    id: string;
    shortId: string;
    name: string;
    image: string;
    state: string;
    status: string;
    running: boolean;
    adbPort: number | null;
    adbSerial: string | null;
    gpuMode: string;
    width: number;
    height: number;
    dpi: number;
    fps: number;
    memoryMb: number;
    cpus: number;
    dataPath: string | null;
    managed: boolean;
    createdAt: string;
};

type RedroidJob = {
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

const RESOLUTION_PRESETS = [
    { label: "1600×900 (Epic 7 Auto chuẩn)", width: 1600, height: 900, dpi: 240 },
    { label: "1280×720 (Game ngang HD)", width: 1280, height: 720, dpi: 240 },
    { label: "720×1280 (Dọc HD)", width: 720, height: 1280, dpi: 320 },
    { label: "1080×1920 (Dọc FHD)", width: 1080, height: 1920, dpi: 420 },
    { label: "1920×1080 (Game ngang FHD)", width: 1920, height: 1080, dpi: 320 },
];

function formatMb(mb: number): string {
    if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
    return `${mb} MB`;
}

function detectTranslatorBadge(image: string): { label: string; className: string } | null {
    const lower = image.toLowerCase();
    if (lower.includes("houdini")) {
        return { label: "Intel Houdini", className: "bg-blue-500/15 text-blue-700 border-blue-500/30 dark:text-blue-400" };
    }
    if (lower.includes("ndk")) {
        return { label: "libndk", className: "bg-amber-500/15 text-amber-700 border-amber-500/30 dark:text-amber-400" };
    }
    return null;
}

export default function RedroidManager() {
    const navigate = useNavigate();

    const [status, setStatus] = useState<RedroidStatusResponse | null>(null);
    const [instances, setInstances] = useState<RedroidInstance[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [busyId, setBusyId] = useState<string | null>(null);

    // Create dialog state (persisted defaults)
    const savedDefaults = readPref<{
        presetId?: string;
        image?: string;
        width?: number;
        height?: number;
        dpi?: number;
        fps?: number;
        gpuMode?: "host" | "guest";
        memoryMb?: number;
        cpus?: number;
        unroot?: boolean;
    }>("amc.redroid.createDefaults", {});
    const [createOpen, setCreateOpen] = useState(false);
    const [formName, setFormName] = useState("redroid-houdini");
    const [selectedPresetId, setSelectedPresetId] = useState(savedDefaults.presetId || "a11-houdini-gapps");
    const [formImage, setFormImage] = useState(savedDefaults.image || "erstt/redroid:11.0.0_houdini_litegapps_ChromeOS");
    const [formWidth, setFormWidth] = useState(savedDefaults.width ?? 1600);
    const [formHeight, setFormHeight] = useState(savedDefaults.height ?? 900);
    const [formDpi, setFormDpi] = useState(savedDefaults.dpi ?? 240);
    const [formFps, setFormFps] = useState(savedDefaults.fps ?? 60);
    const [formGpuMode, setFormGpuMode] = useState<"host" | "guest">(savedDefaults.gpuMode || "host");
    const [formAdbPort, setFormAdbPort] = useState(5556);
    const [formMemoryMb, setFormMemoryMb] = useState(savedDefaults.memoryMb ?? 0);
    const [formCpus, setFormCpus] = useState(savedDefaults.cpus ?? 0);
    const [formUnroot, setFormUnroot] = useState(savedDefaults.unroot ?? true);

    useEffect(() => {
        writePref("amc.redroid.createDefaults", {
            presetId: selectedPresetId,
            image: formImage,
            width: formWidth,
            height: formHeight,
            dpi: formDpi,
            fps: formFps,
            gpuMode: formGpuMode,
            memoryMb: formMemoryMb,
            cpus: formCpus,
            unroot: formUnroot,
        });
    }, [selectedPresetId, formImage, formWidth, formHeight, formDpi, formFps, formGpuMode, formMemoryMb, formCpus, formUnroot]);
    const [submitting, setSubmitting] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);

    // Active creation job polling
    const [activeJob, setActiveJob] = useState<RedroidJob | null>(null);
    const jobPollRef = useRef<number | null>(null);

    // Logs dialog
    const [logsTarget, setLogsTarget] = useState<{ name: string; logs: string; loading: boolean } | null>(null);

    // Delete confirm dialog
    const [deleteTarget, setDeleteTarget] = useState<RedroidInstance | null>(null);
    const [wipeData, setWipeData] = useState(false);

    // Inline container rename state
    const [renamingId, setRenamingId] = useState<string | null>(null);
    const [renameValue, setRenameValue] = useState("");

    const stopJobPolling = useCallback(() => {
        if (jobPollRef.current !== null) {
            window.clearInterval(jobPollRef.current);
            jobPollRef.current = null;
        }
    }, []);

    useEffect(() => {
        return () => stopJobPolling();
    }, [stopJobPolling]);

    const fetchAll = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const [statusRes, instRes] = await Promise.all([
                fetch("/api/redroid/status"),
                fetch("/api/redroid/instances"),
            ]);
            const statusData = await statusRes.json().catch(() => null) as RedroidStatusResponse | null;
            if (statusData) {
                setStatus(statusData);
                setFormAdbPort(statusData.nextFreePort || 5556);
                if (!statusData.host.hasGpu) {
                    setFormGpuMode("guest");
                }
            }
            const instData = await instRes.json().catch(() => null) as {
                success?: boolean;
                instances?: RedroidInstance[];
                error?: string;
            } | null;
            if (!instRes.ok || !instData?.success) {
                throw new Error(instData?.error || `HTTP ${instRes.status}`);
            }
            setInstances(instData.instances ?? []);
        } catch (err) {
            setError(err instanceof Error ? err.message : "Không thể tải danh sách Redroid instances");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void fetchAll();
    }, [fetchAll]);

    const startPollingJob = useCallback((jobId: string) => {
        stopJobPolling();
        const poll = async () => {
            try {
                const res = await fetch(`/api/redroid/jobs/${encodeURIComponent(jobId)}`);
                if (!res.ok) return;
                const job = await res.json() as RedroidJob;
                setActiveJob(job);
                if (job.status === "completed" || job.status === "failed") {
                    stopJobPolling();
                    void fetchAll();
                }
            } catch {
                // Retry on next tick
            }
        };
        void poll();
        jobPollRef.current = window.setInterval(() => {
            void poll();
        }, 1500);
    }, [fetchAll, stopJobPolling]);

    const openCreateDialog = () => {
        setFormError(null);
        const nextPort = status?.nextFreePort ?? 5556;
        setFormAdbPort(nextPort);
        const existingNames = new Set(instances.map((i) => i.name.toLowerCase()));
        if (!existingNames.has("redroid-houdini")) {
            setFormName("redroid-houdini");
        } else {
            let n = 2;
            while (existingNames.has(`redroid-${n}`)) n += 1;
            setFormName(`redroid-${n}`);
        }
        setCreateOpen(true);
    };

    const handleSelectPreset = (preset: RedroidPreset) => {
        setSelectedPresetId(preset.id);
        setFormImage(preset.image);
    };

    const handleCreateSubmit = async () => {
        setFormError(null);
        const trimmedName = formName.trim();
        const trimmedImage = formImage.trim();
        if (!trimmedName || !trimmedImage) {
            setFormError("Vui lòng nhập tên instance và Docker image.");
            return;
        }
        setSubmitting(true);
        try {
            const res = await fetch("/api/redroid/instances", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name: trimmedName,
                    image: trimmedImage,
                    adbPort: Number(formAdbPort),
                    width: Number(formWidth),
                    height: Number(formHeight),
                    dpi: Number(formDpi),
                    fps: Number(formFps),
                    gpuMode: formGpuMode,
                    memoryMb: Number(formMemoryMb) || 0,
                    cpus: Number(formCpus) || 0,
                    unroot: formUnroot,
                }),
            });
            const data = await res.json().catch(() => null) as {
                success?: boolean;
                jobId?: string;
                name?: string;
                adbPort?: number;
                error?: string;
            } | null;
            if (!res.ok || !data?.success || !data.jobId) {
                throw new Error(data?.error || `Tạo instance thất bại (HTTP ${res.status})`);
            }
            setCreateOpen(false);
            setActiveJob({
                id: data.jobId,
                name: data.name || trimmedName,
                image: trimmedImage,
                adbPort: data.adbPort || formAdbPort,
                status: "queued",
                message: "Đã gửi yêu cầu tạo instance...",
                createdAt: new Date().toISOString(),
            });
            startPollingJob(data.jobId);
        } catch (err) {
            setFormError(err instanceof Error ? err.message : "Tạo instance thất bại");
        } finally {
            setSubmitting(false);
        }
    };

    const runLifecycleAction = async (inst: RedroidInstance, action: "start" | "stop" | "restart") => {
        setBusyId(inst.id);
        setError(null);
        try {
            const res = await fetch(`/api/redroid/instances/${encodeURIComponent(inst.id)}/${action}`, {
                method: "POST",
            });
            const data = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `Thao tác ${action} thất bại (HTTP ${res.status})`);
            }
            await fetchAll();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Thao tác thất bại");
        } finally {
            setBusyId(null);
        }
    };

    const openLogs = async (inst: RedroidInstance) => {
        setLogsTarget({ name: inst.name, logs: "", loading: true });
        try {
            const res = await fetch(`/api/redroid/instances/${encodeURIComponent(inst.id)}/logs?tail=150`);
            const data = await res.json().catch(() => null) as { success?: boolean; logs?: string; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `HTTP ${res.status}`);
            }
            setLogsTarget({ name: inst.name, logs: data.logs || "(Không có log)", loading: false });
        } catch (err) {
            setLogsTarget({
                name: inst.name,
                logs: `Lỗi đọc logs: ${err instanceof Error ? err.message : String(err)}`,
                loading: false,
            });
        }
    };

    const submitRename = async (inst: RedroidInstance) => {
        const nextName = renameValue.trim();
        if (!nextName || nextName === inst.name) {
            setRenamingId(null);
            return;
        }
        setBusyId(inst.id);
        setError(null);
        try {
            const res = await fetch(`/api/redroid/instances/${encodeURIComponent(inst.id)}/rename`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: nextName }),
            });
            const data = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `Đổi tên thất bại (HTTP ${res.status})`);
            }
            setRenamingId(null);
            await fetchAll();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Đổi tên container thất bại");
        } finally {
            setBusyId(null);
        }
    };

    const confirmDelete = async () => {
        if (!deleteTarget) return;
        const target = deleteTarget;
        setBusyId(target.id);
        setDeleteTarget(null);
        setError(null);
        try {
            const res = await fetch(
                `/api/redroid/instances/${encodeURIComponent(target.id)}?wipeData=${wipeData ? "true" : "false"}`,
                { method: "DELETE" },
            );
            const data = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `Xóa thất bại (HTTP ${res.status})`);
            }
            await fetchAll();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Không thể xóa instance");
        } finally {
            setBusyId(null);
            setWipeData(false);
        }
    };

    const ramUsedPct = status?.host.totalMb
        ? Math.min(100, Math.round((status.host.usedMb / status.host.totalMb) * 100))
        : 0;

    return (
        <div className="container mx-auto max-w-6xl p-4 md:p-6 space-y-4">
            {/* Top Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                    <Button variant="outline" size="icon" onClick={() => navigate("/")} title="Quay lại danh sách thiết bị">
                        <ArrowLeft className="h-4 w-4" />
                    </Button>
                    <div>
                        <h1 className="flex items-center gap-2 text-lg font-semibold md:text-xl">
                            <Server className="h-5 w-5 text-primary" />
                            Redroid Multi-Instance Manager
                        </h1>
                        <p className="text-xs text-muted-foreground">
                            Tạo, bật/tắt và quản lý nhiều máy ảo Android Redroid trực tiếp trên máy chủ Docker
                        </p>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => void fetchAll()} disabled={loading}>
                        <RefreshCw className={`mr-1.5 h-4 w-4 ${loading ? "animate-spin" : ""}`} />
                        Làm mới
                    </Button>
                    <Button size="sm" onClick={openCreateDialog} disabled={!status?.dockerAvailable}>
                        <Plus className="mr-1.5 h-4 w-4" />
                        Tạo Instance Mới
                    </Button>
                </div>
            </div>

            {/* Host Resource Bar */}
            {status && (
                <div className="grid gap-3 sm:grid-cols-3">
                    <Card>
                        <CardContent className="p-4 flex items-center gap-3">
                            <HardDrive className="h-5 w-5 text-blue-500 shrink-0" />
                            <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex items-center justify-between text-xs">
                                    <span className="text-muted-foreground">RAM Host</span>
                                    <span className="font-mono font-medium">
                                        {formatMb(status.host.usedMb)} / {formatMb(status.host.totalMb)}
                                    </span>
                                </div>
                                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                    <div
                                        className={`h-full transition-all ${ramUsedPct > 85 ? "bg-destructive" : "bg-blue-500"}`}
                                        style={{ width: `${ramUsedPct}%` }}
                                    />
                                </div>
                                <div className="text-[11px] text-muted-foreground">
                                    Còn trống: {formatMb(status.host.freeMb)}
                                </div>
                            </div>
                        </CardContent>
                    </Card>

                    <Card>
                        <CardContent className="p-4 flex items-center gap-3">
                            <Cpu className="h-5 w-5 text-emerald-500 shrink-0" />
                            <div className="min-w-0">
                                <div className="text-xs text-muted-foreground">CPU & GPU Tăng Tốc</div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono text-sm font-semibold">{status.host.cpus} vCPU</span>
                                    <Badge
                                        variant={status.host.hasGpu ? "default" : "secondary"}
                                        className={status.host.hasGpu ? "bg-emerald-600 text-[10px]" : "text-[10px]"}
                                    >
                                        {status.host.hasGpu ? "Intel UHD 630 (/dev/dri)" : "Software GPU"}
                                    </Badge>
                                </div>
                            </div>
                        </CardContent>
                    </Card>

                    <Card>
                        <CardContent className="p-4 flex items-center gap-3">
                            <Monitor className="h-5 w-5 text-purple-500 shrink-0" />
                            <div className="min-w-0">
                                <div className="text-xs text-muted-foreground">Docker Engine & Instances</div>
                                <div className="mt-0.5 flex items-center gap-2">
                                    <Badge variant={status.dockerAvailable ? "default" : "destructive"} className="text-[10px]">
                                        {status.dockerAvailable ? "Docker Connected" : "Socket Missing"}
                                    </Badge>
                                    <span className="text-xs font-medium">
                                        {instances.filter((i) => i.running).length} / {instances.length} đang chạy
                                    </span>
                                </div>
                            </div>
                        </CardContent>
                    </Card>
                </div>
            )}

            {/* Active Create Job Progress Banner */}
            {activeJob && (
                <Card
                    className={
                        activeJob.status === "failed"
                            ? "border-destructive/50 bg-destructive/5"
                            : activeJob.status === "completed"
                                ? "border-emerald-500/50 bg-emerald-500/5"
                                : "border-blue-500/50 bg-blue-500/5"
                    }
                >
                    <CardContent className="p-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-start gap-3 min-w-0 flex-1">
                            {activeJob.status === "completed" ? (
                                <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" />
                            ) : activeJob.status === "failed" ? (
                                <AlertCircle className="h-5 w-5 text-destructive shrink-0 mt-0.5" />
                            ) : (
                                <Spinner className="h-5 w-5 text-blue-600 shrink-0 mt-0.5" />
                            )}
                            <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                                    <span>Instance: {activeJob.name}</span>
                                    <Badge variant="outline" className="text-[10px] uppercase">
                                        {activeJob.status}
                                    </Badge>
                                    <code className="text-[11px] text-muted-foreground">port {activeJob.adbPort}</code>
                                </div>
                                <p className="text-xs text-muted-foreground break-all">{activeJob.message}</p>
                            </div>
                        </div>
                        <div className="flex items-center gap-2">
                            {activeJob.status === "completed" && activeJob.adbSerial && (
                                <Button
                                    size="sm"
                                    onClick={() => navigate(`/device/${encodeURIComponent(activeJob.adbSerial!)}`)}
                                >
                                    <Smartphone className="mr-1.5 h-4 w-4" />
                                    Mở màn hình ngay
                                </Button>
                            )}
                            {(activeJob.status === "completed" || activeJob.status === "failed") && (
                                <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setActiveJob(null)}>
                                    <X className="h-4 w-4" />
                                </Button>
                            )}
                        </div>
                    </CardContent>
                </Card>
            )}

            {/* Error Banner */}
            {error && (
                <div className="flex items-center gap-2 rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{error}</span>
                </div>
            )}

            {/* Instances List */}
            <Card>
                <CardHeader className="pb-3">
                    <CardTitle className="text-base">Danh sách Redroid Containers</CardTitle>
                    <CardDescription>
                        Mỗi instance chạy độc lập với phân vùng <code>/data</code> riêng và chia sẻ Intel UHD 630 vGPU
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                    {loading && instances.length === 0 ? (
                        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
                            <Spinner className="h-4 w-4" />
                            Đang quét các container Redroid...
                        </div>
                    ) : instances.length === 0 ? (
                        <div className="rounded-lg border border-dashed py-12 text-center space-y-3">
                            <p className="text-sm text-muted-foreground">Chưa có container Redroid nào trên máy chủ.</p>
                            <Button size="sm" onClick={openCreateDialog} disabled={!status?.dockerAvailable}>
                                <Plus className="mr-1.5 h-4 w-4" />
                                Tạo Instance đầu tiên
                            </Button>
                        </div>
                    ) : (
                        instances.map((inst) => {
                            const isBusy = busyId === inst.id;
                            const translator = detectTranslatorBadge(inst.image);
                            return (
                                <div
                                    key={inst.id}
                                    className="flex flex-col gap-3 rounded-lg border p-4 md:flex-row md:items-center md:justify-between"
                                >
                                    <div className="min-w-0 space-y-1.5">
                                        <div className="flex flex-wrap items-center gap-2">
                                            {renamingId === inst.id ? (
                                                <div className="flex items-center gap-1">
                                                    <Input
                                                        value={renameValue}
                                                        onChange={(e) => setRenameValue(e.target.value)}
                                                        className="h-7 w-44 text-xs"
                                                        autoFocus
                                                        disabled={isBusy}
                                                        onKeyDown={(e) => {
                                                            if (e.key === "Enter") void submitRename(inst);
                                                            if (e.key === "Escape") setRenamingId(null);
                                                        }}
                                                    />
                                                    <Button
                                                        size="icon"
                                                        variant="ghost"
                                                        className="h-7 w-7 text-emerald-600"
                                                        disabled={isBusy}
                                                        onClick={() => void submitRename(inst)}
                                                        title="Lưu tên container"
                                                    >
                                                        <Check className="h-3.5 w-3.5" />
                                                    </Button>
                                                    <Button
                                                        size="icon"
                                                        variant="ghost"
                                                        className="h-7 w-7"
                                                        disabled={isBusy}
                                                        onClick={() => setRenamingId(null)}
                                                        title="Hủy"
                                                    >
                                                        <X className="h-3.5 w-3.5" />
                                                    </Button>
                                                </div>
                                            ) : (
                                                <span className="inline-flex items-center gap-1 font-semibold text-sm">
                                                    {inst.name}
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            setRenamingId(inst.id);
                                                            setRenameValue(inst.name);
                                                        }}
                                                        className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                                                        title="Đổi tên container"
                                                    >
                                                        <Pencil className="h-3 w-3" />
                                                    </button>
                                                </span>
                                            )}
                                            <Badge
                                                variant={inst.running ? "default" : "secondary"}
                                                className={inst.running ? "bg-emerald-600 text-[10px]" : "text-[10px]"}
                                            >
                                                {inst.running ? "Running" : inst.state}
                                            </Badge>
                                            {translator && (
                                                <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${translator.className}`}>
                                                    {translator.label}
                                                </span>
                                            )}
                                            <Badge variant="outline" className="text-[10px]">
                                                {inst.managed ? "AMC Managed" : "External / Compose"}
                                            </Badge>
                                        </div>

                                        <div className="font-mono text-xs text-muted-foreground break-all">
                                            {inst.image}
                                        </div>

                                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                                            <span>
                                                Màn hình: <strong className="text-foreground">{inst.width}×{inst.height}</strong> @ {inst.fps}fps ({inst.dpi} DPI)
                                            </span>
                                            <span>
                                                GPU: <strong className="text-foreground">{inst.gpuMode}</strong>
                                            </span>
                                            {inst.adbPort && (
                                                <span>
                                                    ADB: <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground">{inst.adbSerial}</code> (port {inst.adbPort})
                                                </span>
                                            )}
                                            {inst.memoryMb > 0 && <span>RAM cap: {formatMb(inst.memoryMb)}</span>}
                                            {inst.cpus > 0 && <span>CPU cap: {inst.cpus}</span>}
                                        </div>
                                        <div className="text-[11px] text-muted-foreground">{inst.status}</div>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                        {inst.running && inst.adbSerial && (
                                            <>
                                                <Button
                                                    size="sm"
                                                    onClick={() => navigate(`/device/${encodeURIComponent(inst.adbSerial!)}`)}
                                                >
                                                    <Smartphone className="mr-1.5 h-3.5 w-3.5" />
                                                    Mở màn hình
                                                </Button>
                                                <Button
                                                    size="icon"
                                                    variant="outline"
                                                    className="h-8 w-8"
                                                    title="App Manager"
                                                    onClick={() => navigate(`/device/${encodeURIComponent(inst.adbSerial!)}?panel=apps`)}
                                                >
                                                    <LayoutGrid className="h-3.5 w-3.5" />
                                                </Button>
                                                <Button
                                                    size="icon"
                                                    variant="outline"
                                                    className="h-8 w-8"
                                                    title="File Manager"
                                                    onClick={() => navigate(`/device/${encodeURIComponent(inst.adbSerial!)}?panel=files`)}
                                                >
                                                    <Folder className="h-3.5 w-3.5" />
                                                </Button>
                                            </>
                                        )}

                                        {!inst.running ? (
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                disabled={isBusy}
                                                onClick={() => void runLifecycleAction(inst, "start")}
                                            >
                                                <Play className="mr-1 h-3.5 w-3.5 text-emerald-600" />
                                                Start
                                            </Button>
                                        ) : (
                                            <>
                                                <Button
                                                    size="icon"
                                                    variant="outline"
                                                    className="h-8 w-8"
                                                    title="Khởi động lại"
                                                    disabled={isBusy}
                                                    onClick={() => void runLifecycleAction(inst, "restart")}
                                                >
                                                    <RotateCw className={`h-3.5 w-3.5 ${isBusy ? "animate-spin" : ""}`} />
                                                </Button>
                                                <Button
                                                    size="icon"
                                                    variant="outline"
                                                    className="h-8 w-8 text-amber-600 hover:text-amber-700"
                                                    title="Dừng container"
                                                    disabled={isBusy}
                                                    onClick={() => void runLifecycleAction(inst, "stop")}
                                                >
                                                    <Square className="h-3.5 w-3.5" />
                                                </Button>
                                            </>
                                        )}

                                        <Button
                                            size="icon"
                                            variant="outline"
                                            className="h-8 w-8"
                                            title="Xem logs container"
                                            onClick={() => void openLogs(inst)}
                                        >
                                            <Terminal className="h-3.5 w-3.5" />
                                        </Button>

                                        <Button
                                            size="icon"
                                            variant="outline"
                                            className="h-8 w-8 text-destructive hover:text-destructive"
                                            title="Xóa container"
                                            disabled={isBusy}
                                            onClick={() => {
                                                setWipeData(false);
                                                setDeleteTarget(inst);
                                            }}
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </Button>
                                    </div>
                                </div>
                            );
                        })
                    )}
                </CardContent>
            </Card>

            {/* ==================== CREATE INSTANCE DIALOG ==================== */}
            <Dialog open={createOpen} onOpenChange={setCreateOpen}>
                <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
                    <DialogHeader>
                        <DialogTitle>Tạo Redroid Instance Mới</DialogTitle>
                        <DialogDescription>
                            Chọn bản Android (Intel Houdini hoặc libndk), độ phân giải và cổng ADB. Image sẽ tự pull nếu chưa có sẵn.
                        </DialogDescription>
                    </DialogHeader>

                    <div className="space-y-4 py-2">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="inst-name">Tên Instance</Label>
                                <Input
                                    id="inst-name"
                                    value={formName}
                                    onChange={(e) => setFormName(e.target.value)}
                                    placeholder="redroid-houdini"
                                />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="inst-port">Cổng ADB (nên dùng số chẵn 5556+)</Label>
                                <Input
                                    id="inst-port"
                                    type="number"
                                    min={5555}
                                    max={5999}
                                    value={formAdbPort}
                                    onChange={(e) => setFormAdbPort(Number(e.target.value))}
                                />
                            </div>
                        </div>

                        {/* Image Presets */}
                        <div className="space-y-2">
                            <Label>Chọn Preset ROM Android</Label>
                            <div className="grid gap-2">
                                {(status?.presets ?? []).map((preset) => {
                                    const active = selectedPresetId === preset.id && formImage === preset.image;
                                    return (
                                        <button
                                            key={preset.id}
                                            type="button"
                                            onClick={() => handleSelectPreset(preset)}
                                            className={`rounded-md border p-2.5 text-left transition-colors ${
                                                active
                                                    ? "border-primary bg-primary/5 ring-1 ring-primary"
                                                    : "hover:bg-muted/40"
                                            }`}
                                        >
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="text-xs font-semibold">{preset.label}</span>
                                                <Badge variant="outline" className="text-[10px]">
                                                    {preset.translator}
                                                </Badge>
                                                {preset.gapps && (
                                                    <Badge variant="secondary" className="text-[10px]">
                                                        CH Play
                                                    </Badge>
                                                )}
                                            </div>
                                            <p className="mt-1 text-[11px] text-muted-foreground">{preset.note}</p>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <Label htmlFor="inst-image">Docker Image (tùy chỉnh nếu cần)</Label>
                            <Input
                                id="inst-image"
                                value={formImage}
                                onChange={(e) => setFormImage(e.target.value)}
                                className="font-mono text-xs"
                            />
                        </div>

                        {/* Resolution quick presets */}
                        <div className="space-y-2">
                            <Label>Độ phân giải nhanh</Label>
                            <div className="flex flex-wrap gap-1.5">
                                {RESOLUTION_PRESETS.map((rp) => (
                                    <Button
                                        key={rp.label}
                                        type="button"
                                        size="sm"
                                        variant={formWidth === rp.width && formHeight === rp.height ? "default" : "outline"}
                                        className="h-7 text-xs"
                                        onClick={() => {
                                            setFormWidth(rp.width);
                                            setFormHeight(rp.height);
                                            setFormDpi(rp.dpi);
                                        }}
                                    >
                                        {rp.label}
                                    </Button>
                                ))}
                            </div>
                            <div className="grid grid-cols-4 gap-2 pt-1">
                                <div className="space-y-1">
                                    <Label className="text-[11px]">Width</Label>
                                    <Input type="number" value={formWidth} onChange={(e) => setFormWidth(Number(e.target.value))} className="h-8 text-xs" />
                                </div>
                                <div className="space-y-1">
                                    <Label className="text-[11px]">Height</Label>
                                    <Input type="number" value={formHeight} onChange={(e) => setFormHeight(Number(e.target.value))} className="h-8 text-xs" />
                                </div>
                                <div className="space-y-1">
                                    <Label className="text-[11px]">DPI</Label>
                                    <Input type="number" value={formDpi} onChange={(e) => setFormDpi(Number(e.target.value))} className="h-8 text-xs" />
                                </div>
                                <div className="space-y-1">
                                    <Label className="text-[11px]">FPS</Label>
                                    <Input type="number" value={formFps} onChange={(e) => setFormFps(Number(e.target.value))} className="h-8 text-xs" />
                                </div>
                            </div>
                        </div>

                        {/* GPU + Resource caps */}
                        <div className="grid grid-cols-3 gap-2">
                            <div className="space-y-1">
                                <Label className="text-xs">GPU Mode</Label>
                                <select
                                    value={formGpuMode}
                                    onChange={(e) => setFormGpuMode(e.target.value as "host" | "guest")}
                                    className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                                >
                                    <option value="host">host (Intel UHD 630)</option>
                                    <option value="guest">guest (SwiftShader)</option>
                                </select>
                            </div>
                            <div className="space-y-1">
                                <Label className="text-xs">Giới hạn RAM (MB, 0=Auto)</Label>
                                <Input
                                    type="number"
                                    min={0}
                                    step={512}
                                    value={formMemoryMb}
                                    onChange={(e) => setFormMemoryMb(Number(e.target.value))}
                                    className="h-8 text-xs"
                                />
                            </div>
                            <div className="space-y-1">
                                <Label className="text-xs">Giới hạn CPU (0=Auto)</Label>
                                <Input
                                    type="number"
                                    min={0}
                                    step={1}
                                    value={formCpus}
                                    onChange={(e) => setFormCpus(Number(e.target.value))}
                                    className="h-8 text-xs"
                                />
                            </div>
                        </div>

                        <div className="flex items-start gap-2.5 rounded-md border p-3">
                            <Checkbox
                                id="inst-unroot"
                                checked={formUnroot}
                                onCheckedChange={(v) => setFormUnroot(Boolean(v))}
                            />
                            <div className="space-y-0.5">
                                <Label htmlFor="inst-unroot" className="text-xs font-medium cursor-pointer">
                                    Gỡ file root <code>/system/xbin/su</code> (Khuyên dùng cho game)
                                </Label>
                                <p className="text-[11px] text-muted-foreground">
                                    Tránh game chặn máy root như Epic Seven (<code>code:700000</code>). Tự động sửa symlink <code>libhoudini.so</code> nếu dùng image Houdini.
                                </p>
                            </div>
                        </div>

                        {formError && (
                            <div className="rounded border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                                {formError}
                            </div>
                        )}
                    </div>

                    <DialogFooter>
                        <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={submitting}>
                            Hủy
                        </Button>
                        <Button onClick={() => void handleCreateSubmit()} disabled={submitting}>
                            {submitting ? "Đang gửi..." : "Tạo & Khởi chạy"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* ==================== LOGS DIALOG ==================== */}
            <Dialog open={Boolean(logsTarget)} onOpenChange={(open) => !open && setLogsTarget(null)}>
                <DialogContent className="sm:max-w-2xl">
                    <DialogHeader>
                        <DialogTitle>Container Logs: {logsTarget?.name}</DialogTitle>
                        <DialogDescription>150 dòng log gần nhất từ Docker container</DialogDescription>
                    </DialogHeader>
                    <div className="max-h-[60vh] overflow-auto rounded-md border bg-zinc-950 p-3 font-mono text-[11px] text-zinc-100 whitespace-pre-wrap">
                        {logsTarget?.loading ? "Đang tải logs..." : logsTarget?.logs}
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setLogsTarget(null)}>Đóng</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* ==================== DELETE CONFIRM DIALOG ==================== */}
            <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>Xóa Redroid Instance?</DialogTitle>
                        <DialogDescription>
                            Container <strong>{deleteTarget?.name}</strong> sẽ bị dừng và xóa khỏi Docker.
                        </DialogDescription>
                    </DialogHeader>
                    {deleteTarget?.managed ? (
                        <div className="flex items-start gap-2.5 rounded-md border p-3">
                            <Checkbox
                                id="wipe-data"
                                checked={wipeData}
                                onCheckedChange={(v) => setWipeData(Boolean(v))}
                            />
                            <div className="space-y-0.5">
                                <Label htmlFor="wipe-data" className="text-xs font-medium cursor-pointer">
                                    Xóa luôn toàn bộ dữ liệu <code>/data</code> của máy ảo này
                                </Label>
                                <p className="text-[11px] text-muted-foreground">
                                    Bỏ chọn nếu muốn giữ lại app & game đã cài trong thư mục dữ liệu trên đĩa.
                                </p>
                            </div>
                        </div>
                    ) : (
                        <p className="text-xs text-muted-foreground">
                            Lưu ý: Đây là container được tạo ngoài AMC (ví dụ docker-compose), dữ liệu <code>/data</code> trên host sẽ được giữ nguyên.
                        </p>
                    )}
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setDeleteTarget(null)}>Hủy</Button>
                        <Button variant="destructive" onClick={() => void confirmDelete()}>
                            Xóa Instance
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
