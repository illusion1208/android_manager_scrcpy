import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    AlertCircle,
    ArrowUp,
    CheckCircle2,
    Download,
    Eraser,
    File as FileIcon,
    Folder,
    FolderPlus,
    LayoutGrid,
    PackagePlus,
    Play,
    RefreshCw,
    Search,
    Square,
    Trash2,
    Upload,
    X,
} from "lucide-react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Badge } from "../components/ui/badge";
import { Spinner } from "../components/ui/spinner";
import { readPref, writePref } from "../lib/preferences";

export type DeviceToolsMode = "apps" | "files" | null;

type DeviceToolsPanelProps = {
    serial: string;
    mode: DeviceToolsMode;
    onModeChange: (mode: "apps" | "files") => void;
    onClose: () => void;
    onRequestInstallApk?: () => void;
};

type AppEntry = {
    packageName: string;
    apkPath: string;
    isSystem: boolean;
    running: boolean;
};

type FileEntry = {
    name: string;
    path: string;
    isDir: boolean;
    size: number;
    modifiedAt: string | null;
};

type Notice = {
    kind: "success" | "error";
    text: string;
};

const QUICK_DIRS = [
    { label: "/sdcard", path: "/sdcard" },
    { label: "Download", path: "/sdcard/Download" },
    { label: "DCIM", path: "/sdcard/DCIM" },
    { label: "Pictures", path: "/sdcard/Pictures" },
    { label: "Android/obb", path: "/sdcard/Android/obb" },
];

const PROTECTED_CLIENT_PATHS = new Set([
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
    "/data",
]);

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

function formatDate(iso: string | null): string {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(undefined, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
    });
}

function shortPackageLabel(pkg: string): string {
    const parts = pkg.split(".");
    return parts[parts.length - 1] || pkg;
}

export function DeviceToolsPanel({
    serial,
    mode,
    onModeChange,
    onClose,
    onRequestInstallApk,
}: DeviceToolsPanelProps) {
    // ---- Notice banner ----
    const [notice, setNotice] = useState<Notice | null>(null);
    const noticeTimerRef = useRef<number | null>(null);

    const showNotice = useCallback((kind: "success" | "error", text: string) => {
        if (noticeTimerRef.current) {
            window.clearTimeout(noticeTimerRef.current);
            noticeTimerRef.current = null;
        }
        setNotice({ kind, text });
        if (kind === "success") {
            noticeTimerRef.current = window.setTimeout(() => {
                setNotice(null);
            }, 4500);
        }
    }, []);

    // ---- Apps state ----
    const [appFilterType, setAppFilterType] = useState<"user" | "all">(() =>
        readPref<"user" | "all">("amc.tools.appFilter", "user"),
    );
    const [appQuery, setAppQuery] = useState("");
    const [apps, setApps] = useState<AppEntry[]>([]);
    const [appsLoading, setAppsLoading] = useState(false);
    const [busyPkg, setBusyPkg] = useState<string | null>(null);

    // ---- Files state ----
    const [currentDir, setCurrentDir] = useState<string>(() => readPref("amc.tools.lastDir", "/sdcard"));

    useEffect(() => {
        writePref("amc.tools.appFilter", appFilterType);
    }, [appFilterType]);

    useEffect(() => {
        writePref("amc.tools.lastDir", currentDir);
    }, [currentDir]);
    const [parentDir, setParentDir] = useState<string | null>("/");
    const [entries, setEntries] = useState<FileEntry[]>([]);
    const [filesLoading, setFilesLoading] = useState(false);
    const [fileBusyPath, setFileBusyPath] = useState<string | null>(null);
    const [showMkdir, setShowMkdir] = useState(false);
    const [newFolderName, setNewFolderName] = useState("");
    const [mkdirBusy, setMkdirBusy] = useState(false);
    const [fileDragOver, setFileDragOver] = useState(false);
    const [uploadState, setUploadState] = useState<{
        active: boolean;
        filename: string;
        progress: number;
        loadedBytes: number;
        totalBytes: number;
    }>({ active: false, filename: "", progress: 0, loadedBytes: 0, totalBytes: 0 });

    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const uploadXhrRef = useRef<XMLHttpRequest | null>(null);
    const dragDepthRef = useRef(0);

    useEffect(() => {
        return () => {
            if (noticeTimerRef.current) {
                window.clearTimeout(noticeTimerRef.current);
            }
            if (uploadXhrRef.current) {
                uploadXhrRef.current.abort();
                uploadXhrRef.current = null;
            }
        };
    }, []);

    // Close on Escape
    useEffect(() => {
        if (!mode) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [mode, onClose]);

    // ---- Fetch Apps ----
    const fetchApps = useCallback(async (typeOverride?: "user" | "all") => {
        const targetType = typeOverride ?? appFilterType;
        setAppsLoading(true);
        try {
            const res = await fetch(
                `/api/adb/device/${encodeURIComponent(serial)}/apps?type=${targetType}`,
            );
            const data = await res.json().catch(() => null) as {
                success?: boolean;
                apps?: AppEntry[];
                error?: string;
            } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `HTTP ${res.status}`);
            }
            setApps(data.apps ?? []);
        } catch (err) {
            showNotice("error", err instanceof Error ? err.message : "Không tải được danh sách ứng dụng");
        } finally {
            setAppsLoading(false);
        }
    }, [serial, appFilterType, showNotice]);

    // ---- Fetch Files ----
    const fetchFiles = useCallback(async (targetPath: string) => {
        setFilesLoading(true);
        try {
            const res = await fetch(
                `/api/adb/device/${encodeURIComponent(serial)}/files?path=${encodeURIComponent(targetPath)}`,
            );
            const data = await res.json().catch(() => null) as {
                success?: boolean;
                path?: string;
                parent?: string | null;
                entries?: FileEntry[];
                error?: string;
            } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `HTTP ${res.status}`);
            }
            setCurrentDir(data.path || targetPath);
            setParentDir(data.parent ?? null);
            setEntries(data.entries ?? []);
        } catch (err) {
            showNotice("error", err instanceof Error ? err.message : "Không đọc được thư mục trên thiết bị");
        } finally {
            setFilesLoading(false);
        }
    }, [serial, showNotice]);

    useEffect(() => {
        if (mode === "apps") {
            void fetchApps();
        } else if (mode === "files") {
            void fetchFiles(currentDir);
        }
    }, [mode, appFilterType, fetchApps, fetchFiles, currentDir]);

    // ---- App Actions ----
    const runAppAction = async (
        pkg: string,
        action: "launch" | "force-stop" | "clear-data" | "uninstall",
    ) => {
        if (action === "clear-data") {
            if (!window.confirm(`Xóa toàn bộ dữ liệu (data & cache) của "${pkg}"?`)) return;
        }
        if (action === "uninstall") {
            if (!window.confirm(`Gỡ cài đặt ứng dụng "${pkg}" khỏi thiết bị?`)) return;
        }

        setBusyPkg(pkg);
        try {
            const isDelete = action === "uninstall";
            const url = isDelete
                ? `/api/adb/device/${encodeURIComponent(serial)}/apps/${encodeURIComponent(pkg)}`
                : `/api/adb/device/${encodeURIComponent(serial)}/apps/${encodeURIComponent(pkg)}/${action}`;
            const res = await fetch(url, { method: isDelete ? "DELETE" : "POST" });
            const data = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `Thao tác thất bại (HTTP ${res.status})`);
            }

            const labels: Record<typeof action, string> = {
                launch: `Đã mở ${pkg}`,
                "force-stop": `Đã dừng ${pkg}`,
                "clear-data": `Đã xóa dữ liệu ${pkg}`,
                uninstall: `Đã gỡ cài đặt ${pkg}`,
            };
            showNotice("success", labels[action]);
            await fetchApps();
        } catch (err) {
            showNotice("error", err instanceof Error ? err.message : "Thao tác thất bại");
        } finally {
            setBusyPkg(null);
        }
    };

    const filteredApps = useMemo(() => {
        const q = appQuery.trim().toLowerCase();
        if (!q) return apps;
        return apps.filter((a) => a.packageName.toLowerCase().includes(q));
    }, [apps, appQuery]);

    const runningCount = useMemo(() => apps.filter((a) => a.running).length, [apps]);

    // ---- File Actions ----
    const handleCreateFolder = async () => {
        const name = newFolderName.trim().replace(/[/\\]/g, "");
        if (!name) return;
        setMkdirBusy(true);
        try {
            const fullPath = currentDir === "/" ? `/${name}` : `${currentDir}/${name}`;
            const res = await fetch(
                `/api/adb/device/${encodeURIComponent(serial)}/files/mkdir`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: fullPath }),
                },
            );
            const data = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `HTTP ${res.status}`);
            }
            setNewFolderName("");
            setShowMkdir(false);
            showNotice("success", `Đã tạo thư mục "${name}"`);
            await fetchFiles(currentDir);
        } catch (err) {
            showNotice("error", err instanceof Error ? err.message : "Không tạo được thư mục");
        } finally {
            setMkdirBusy(false);
        }
    };

    const handleDeleteFile = async (entry: FileEntry) => {
        if (PROTECTED_CLIENT_PATHS.has(entry.path)) {
            showNotice("error", `Không thể xóa thư mục hệ thống ${entry.path}`);
            return;
        }
        const label = entry.isDir ? `thư mục "${entry.name}" và toàn bộ nội dung bên trong` : `tệp "${entry.name}"`;
        if (!window.confirm(`Bạn có chắc muốn xóa ${label}?`)) return;

        setFileBusyPath(entry.path);
        try {
            const res = await fetch(
                `/api/adb/device/${encodeURIComponent(serial)}/files?path=${encodeURIComponent(entry.path)}`,
                { method: "DELETE" },
            );
            const data = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `HTTP ${res.status}`);
            }
            showNotice("success", `Đã xóa ${entry.name}`);
            await fetchFiles(currentDir);
        } catch (err) {
            showNotice("error", err instanceof Error ? err.message : "Xóa thất bại");
        } finally {
            setFileBusyPath(null);
        }
    };

    const uploadSingleFile = useCallback((file: File, targetDir: string) => {
        return new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            uploadXhrRef.current = xhr;
            const endpoint = `/api/adb/device/${encodeURIComponent(serial)}/files/upload?dir=${encodeURIComponent(targetDir)}&filename=${encodeURIComponent(file.name)}`;
            xhr.open("POST", endpoint, true);
            xhr.setRequestHeader("Content-Type", "application/octet-stream");

            setUploadState({
                active: true,
                filename: file.name,
                progress: 0,
                loadedBytes: 0,
                totalBytes: file.size,
            });

            xhr.upload.onprogress = (ev) => {
                if (!ev.lengthComputable) return;
                const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
                setUploadState({
                    active: true,
                    filename: file.name,
                    progress: pct,
                    loadedBytes: ev.loaded,
                    totalBytes: ev.total,
                });
            };

            xhr.onload = () => {
                if (uploadXhrRef.current === xhr) uploadXhrRef.current = null;
                try {
                    const data = JSON.parse(xhr.responseText || "{}") as { success?: boolean; error?: string };
                    if (xhr.status >= 200 && xhr.status < 300 && data.success) {
                        resolve();
                    } else {
                        reject(new Error(data.error || `Upload lỗi (HTTP ${xhr.status})`));
                    }
                } catch {
                    reject(new Error(`Upload lỗi (HTTP ${xhr.status})`));
                }
            };

            xhr.onerror = () => {
                if (uploadXhrRef.current === xhr) uploadXhrRef.current = null;
                reject(new Error("Mất kết nối khi tải tệp lên"));
            };

            xhr.onabort = () => {
                if (uploadXhrRef.current === xhr) uploadXhrRef.current = null;
                reject(new Error("__ABORTED__"));
            };

            xhr.send(file);
        });
    }, [serial]);

    const handleUploadFiles = useCallback(async (fileList: FileList | File[]) => {
        const files = Array.from(fileList);
        if (files.length === 0) return;
        let uploadedCount = 0;
        try {
            for (const f of files) {
                await uploadSingleFile(f, currentDir);
                uploadedCount += 1;
            }
            showNotice(
                "success",
                uploadedCount === 1
                    ? `Đã tải lên "${files[0].name}" vào ${currentDir}`
                    : `Đã tải lên ${uploadedCount} tệp vào ${currentDir}`,
            );
            await fetchFiles(currentDir);
        } catch (err) {
            if (err instanceof Error && err.message === "__ABORTED__") {
                showNotice("error", "Đã hủy tải tệp lên");
            } else {
                showNotice("error", err instanceof Error ? err.message : "Upload thất bại");
            }
        } finally {
            setUploadState({ active: false, filename: "", progress: 0, loadedBytes: 0, totalBytes: 0 });
        }
    }, [currentDir, fetchFiles, showNotice, uploadSingleFile]);

    const cancelUpload = () => {
        if (uploadXhrRef.current) {
            uploadXhrRef.current.abort();
            uploadXhrRef.current = null;
        }
    };

    const breadcrumbs = useMemo(() => {
        const parts = currentDir.split("/").filter(Boolean);
        const items: Array<{ label: string; path: string }> = [{ label: "/", path: "/" }];
        let acc = "";
        for (const p of parts) {
            acc += `/${p}`;
            items.push({ label: p, path: acc });
        }
        return items;
    }, [currentDir]);

    if (!mode) return null;

    return (
        <div
            className="fixed inset-0 z-[9990] flex justify-end bg-black/50 backdrop-blur-xs"
            onClick={onClose}
            onDragEnter={(e) => e.stopPropagation()}
            onDragOver={(e) => e.stopPropagation()}
            onDrop={(e) => e.stopPropagation()}
        >
            <div
                className="flex h-full w-full max-w-2xl flex-col border-l bg-background shadow-2xl"
                onClick={(e) => e.stopPropagation()}
            >
                {/* Header */}
                <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
                    <div className="flex items-center gap-2 min-w-0">
                        <div className="inline-flex rounded-md border bg-muted/40 p-0.5">
                            <button
                                type="button"
                                onClick={() => onModeChange("apps")}
                                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                                    mode === "apps"
                                        ? "bg-background text-foreground shadow-xs"
                                        : "text-muted-foreground hover:text-foreground"
                                }`}
                            >
                                <LayoutGrid className="h-3.5 w-3.5" />
                                App Manager
                            </button>
                            <button
                                type="button"
                                onClick={() => onModeChange("files")}
                                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                                    mode === "files"
                                        ? "bg-background text-foreground shadow-xs"
                                        : "text-muted-foreground hover:text-foreground"
                                }`}
                            >
                                <Folder className="h-3.5 w-3.5" />
                                File Manager
                            </button>
                        </div>
                        <code className="hidden sm:inline-block truncate rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                            {serial}
                        </code>
                    </div>
                    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={onClose} title="Đóng (Esc)">
                        <X className="h-4 w-4" />
                    </Button>
                </div>

                {/* Inline Notice */}
                {notice && (
                    <div
                        className={`mx-4 mt-3 flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs ${
                            notice.kind === "success"
                                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                : "border-destructive/50 bg-destructive/10 text-destructive"
                        }`}
                    >
                        <div className="flex items-center gap-2 min-w-0">
                            {notice.kind === "success" ? (
                                <CheckCircle2 className="h-4 w-4 shrink-0" />
                            ) : (
                                <AlertCircle className="h-4 w-4 shrink-0" />
                            )}
                            <span className="break-words">{notice.text}</span>
                        </div>
                        <button type="button" onClick={() => setNotice(null)} className="shrink-0 opacity-70 hover:opacity-100">
                            <X className="h-3.5 w-3.5" />
                        </button>
                    </div>
                )}

                {/* ==================== APPS TAB ==================== */}
                {mode === "apps" && (
                    <div className="flex min-h-0 flex-1 flex-col p-4 gap-3">
                        <div className="flex flex-wrap items-center gap-2">
                            <div className="relative flex-1 min-w-[180px]">
                                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                                <Input
                                    value={appQuery}
                                    onChange={(e) => setAppQuery(e.target.value)}
                                    placeholder="Tìm package (vd: epic7, qooapp...)"
                                    className="h-8 pl-8 text-xs"
                                />
                            </div>
                            <div className="inline-flex rounded-md border bg-muted/40 p-0.5 text-xs">
                                <button
                                    type="button"
                                    onClick={() => setAppFilterType("user")}
                                    className={`rounded px-2 py-1 font-medium ${
                                        appFilterType === "user" ? "bg-background shadow-xs" : "text-muted-foreground"
                                    }`}
                                >
                                    Người dùng
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setAppFilterType("all")}
                                    className={`rounded px-2 py-1 font-medium ${
                                        appFilterType === "all" ? "bg-background shadow-xs" : "text-muted-foreground"
                                    }`}
                                >
                                    Tất cả
                                </button>
                            </div>
                            {onRequestInstallApk && (
                                <Button size="sm" variant="outline" className="h-8 text-xs" onClick={onRequestInstallApk}>
                                    <PackagePlus className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                                    Cài APK
                                </Button>
                            )}
                            <Button
                                size="icon"
                                variant="outline"
                                className="h-8 w-8"
                                onClick={() => void fetchApps()}
                                disabled={appsLoading}
                                title="Làm mới"
                            >
                                <RefreshCw className={`h-3.5 w-3.5 ${appsLoading ? "animate-spin" : ""}`} />
                            </Button>
                        </div>

                        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                            <span>
                                Hiển thị <strong>{filteredApps.length}</strong> / {apps.length} ứng dụng
                                {runningCount > 0 && ` • ${runningCount} đang chạy`}
                            </span>
                            <span>Kéo thả file .apk / .xapk lên màn hình để cài nhanh</span>
                        </div>

                        <div className="flex-1 overflow-y-auto rounded-md border divide-y">
                            {appsLoading && apps.length === 0 ? (
                                <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                                    <Spinner className="h-4 w-4" />
                                    Đang đọc danh sách ứng dụng...
                                </div>
                            ) : filteredApps.length === 0 ? (
                                <div className="py-12 text-center text-xs text-muted-foreground">
                                    Không tìm thấy ứng dụng phù hợp
                                </div>
                            ) : (
                                filteredApps.map((app) => {
                                    const isBusy = busyPkg === app.packageName;
                                    return (
                                        <div
                                            key={app.packageName}
                                            className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-muted/40"
                                        >
                                            <div className="min-w-0 flex-1">
                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                    <span className="font-medium text-xs truncate">
                                                        {shortPackageLabel(app.packageName)}
                                                    </span>
                                                    {app.running && (
                                                        <Badge variant="default" className="h-4 px-1.5 text-[10px] bg-emerald-600">
                                                            Running
                                                        </Badge>
                                                    )}
                                                    {app.isSystem && (
                                                        <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                                                            System
                                                        </Badge>
                                                    )}
                                                </div>
                                                <div className="truncate font-mono text-[11px] text-muted-foreground">
                                                    {app.packageName}
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-1 shrink-0">
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-7 w-7 text-emerald-600 hover:text-emerald-700"
                                                    title="Mở ứng dụng"
                                                    disabled={isBusy}
                                                    onClick={() => void runAppAction(app.packageName, "launch")}
                                                >
                                                    <Play className="h-3.5 w-3.5" />
                                                </Button>
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-7 w-7 text-amber-600 hover:text-amber-700"
                                                    title="Force Stop (Buộc dừng)"
                                                    disabled={isBusy}
                                                    onClick={() => void runAppAction(app.packageName, "force-stop")}
                                                >
                                                    <Square className="h-3.5 w-3.5" />
                                                </Button>
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-7 w-7 text-blue-600 hover:text-blue-700"
                                                    title="Xóa dữ liệu (Clear Data)"
                                                    disabled={isBusy}
                                                    onClick={() => void runAppAction(app.packageName, "clear-data")}
                                                >
                                                    <Eraser className="h-3.5 w-3.5" />
                                                </Button>
                                                {!app.isSystem && (
                                                    <Button
                                                        variant="ghost"
                                                        size="icon"
                                                        className="h-7 w-7 text-destructive hover:text-destructive"
                                                        title="Gỡ cài đặt"
                                                        disabled={isBusy}
                                                        onClick={() => void runAppAction(app.packageName, "uninstall")}
                                                    >
                                                        <Trash2 className="h-3.5 w-3.5" />
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                        </div>
                    </div>
                )}

                {/* ==================== FILES TAB ==================== */}
                {mode === "files" && (
                    <div
                        className="relative flex min-h-0 flex-1 flex-col p-4 gap-3"
                        onDragEnter={(e) => {
                            if (!e.dataTransfer?.types?.includes("Files")) return;
                            e.preventDefault();
                            e.stopPropagation();
                            dragDepthRef.current += 1;
                            setFileDragOver(true);
                        }}
                        onDragOver={(e) => {
                            if (!e.dataTransfer?.types?.includes("Files")) return;
                            e.preventDefault();
                            e.stopPropagation();
                            e.dataTransfer.dropEffect = "copy";
                        }}
                        onDragLeave={(e) => {
                            if (!e.dataTransfer?.types?.includes("Files")) return;
                            e.preventDefault();
                            e.stopPropagation();
                            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                            if (dragDepthRef.current === 0) setFileDragOver(false);
                        }}
                        onDrop={(e) => {
                            if (!e.dataTransfer?.files?.length) return;
                            e.preventDefault();
                            e.stopPropagation();
                            dragDepthRef.current = 0;
                            setFileDragOver(false);
                            void handleUploadFiles(e.dataTransfer.files);
                        }}
                    >
                        {fileDragOver && (
                            <div className="pointer-events-none absolute inset-4 z-30 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-primary bg-background/90 backdrop-blur-xs">
                                <Upload className="h-8 w-8 text-primary" />
                                <p className="text-sm font-semibold">Thả tệp để tải lên {currentDir}</p>
                            </div>
                        )}

                        <input
                            ref={fileInputRef}
                            type="file"
                            multiple
                            className="hidden"
                            onChange={(e) => {
                                if (e.target.files?.length) {
                                    void handleUploadFiles(e.target.files);
                                }
                                e.target.value = "";
                            }}
                        />

                        {/* Quick directory shortcuts */}
                        <div className="flex flex-wrap items-center gap-1.5">
                            {QUICK_DIRS.map((q) => (
                                <button
                                    key={q.path}
                                    type="button"
                                    onClick={() => setCurrentDir(q.path)}
                                    className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                                        currentDir === q.path
                                            ? "border-primary bg-primary text-primary-foreground"
                                            : "bg-muted/40 text-muted-foreground hover:text-foreground"
                                    }`}
                                >
                                    {q.label}
                                </button>
                            ))}
                        </div>

                        {/* Breadcrumb + Toolbar */}
                        <div className="flex items-center gap-1.5">
                            <Button
                                size="icon"
                                variant="outline"
                                className="h-8 w-8 shrink-0"
                                disabled={!parentDir || filesLoading}
                                onClick={() => parentDir && setCurrentDir(parentDir)}
                                title="Lên thư mục cha"
                            >
                                <ArrowUp className="h-3.5 w-3.5" />
                            </Button>

                            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto rounded-md border bg-muted/30 px-2 py-1 text-xs font-mono [scrollbar-width:none]">
                                {breadcrumbs.map((bc, idx) => (
                                    <span key={bc.path} className="inline-flex items-center shrink-0">
                                        {idx > 1 && <span className="mx-0.5 text-muted-foreground">/</span>}
                                        <button
                                            type="button"
                                            onClick={() => setCurrentDir(bc.path)}
                                            className="rounded px-1 py-0.5 hover:bg-accent"
                                        >
                                            {bc.label}
                                        </button>
                                    </span>
                                ))}
                            </div>

                            <Button
                                size="sm"
                                variant="outline"
                                className="h-8 shrink-0 text-xs"
                                onClick={() => setShowMkdir((v) => !v)}
                                title="Tạo thư mục mới"
                            >
                                <FolderPlus className="h-3.5 w-3.5 sm:mr-1" />
                                <span className="hidden sm:inline">Thư mục</span>
                            </Button>
                            <Button
                                size="sm"
                                variant="default"
                                className="h-8 shrink-0 text-xs"
                                disabled={uploadState.active}
                                onClick={() => fileInputRef.current?.click()}
                                title="Tải tệp lên thư mục hiện tại"
                            >
                                <Upload className="h-3.5 w-3.5 sm:mr-1" />
                                <span className="hidden sm:inline">Upload</span>
                            </Button>
                            <Button
                                size="icon"
                                variant="outline"
                                className="h-8 w-8 shrink-0"
                                disabled={filesLoading}
                                onClick={() => void fetchFiles(currentDir)}
                                title="Làm mới"
                            >
                                <RefreshCw className={`h-3.5 w-3.5 ${filesLoading ? "animate-spin" : ""}`} />
                            </Button>
                        </div>

                        {/* Inline New Folder form */}
                        {showMkdir && (
                            <div className="flex items-center gap-2 rounded-md border bg-muted/30 p-2">
                                <Input
                                    value={newFolderName}
                                    onChange={(e) => setNewFolderName(e.target.value)}
                                    placeholder="Tên thư mục mới..."
                                    className="h-8 text-xs"
                                    autoFocus
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") void handleCreateFolder();
                                        if (e.key === "Escape") setShowMkdir(false);
                                    }}
                                />
                                <Button size="sm" className="h-8 text-xs" disabled={mkdirBusy || !newFolderName.trim()} onClick={() => void handleCreateFolder()}>
                                    {mkdirBusy ? "Đang tạo..." : "Tạo"}
                                </Button>
                                <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={() => setShowMkdir(false)}>
                                    Hủy
                                </Button>
                            </div>
                        )}

                        {/* Upload progress */}
                        {uploadState.active && (
                            <div className="rounded-md border bg-muted/40 p-2.5 text-xs space-y-1.5">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="truncate font-medium">
                                        Đang đẩy lên: {uploadState.filename} ({uploadState.progress}%)
                                    </span>
                                    <button
                                        type="button"
                                        onClick={cancelUpload}
                                        className="text-muted-foreground hover:text-destructive"
                                        title="Hủy tải lên"
                                    >
                                        <X className="h-3.5 w-3.5" />
                                    </button>
                                </div>
                                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                    <div
                                        className="h-full bg-primary transition-all duration-150"
                                        style={{ width: `${uploadState.progress}%` }}
                                    />
                                </div>
                                <div className="text-right font-mono text-[10px] text-muted-foreground">
                                    {formatBytes(uploadState.loadedBytes)} / {formatBytes(uploadState.totalBytes)}
                                </div>
                            </div>
                        )}

                        {/* File list */}
                        <div className="flex-1 overflow-y-auto rounded-md border divide-y">
                            {filesLoading && entries.length === 0 ? (
                                <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                                    <Spinner className="h-4 w-4" />
                                    Đang đọc {currentDir}...
                                </div>
                            ) : entries.length === 0 ? (
                                <div className="py-12 text-center text-xs text-muted-foreground">
                                    Thư mục trống (kéo thả tệp vào đây để tải lên)
                                </div>
                            ) : (
                                entries.map((entry) => {
                                    const isBusy = fileBusyPath === entry.path;
                                    const isProtected = PROTECTED_CLIENT_PATHS.has(entry.path);
                                    const downloadHref = `/api/adb/device/${encodeURIComponent(serial)}/files/download?path=${encodeURIComponent(entry.path)}`;
                                    return (
                                        <div
                                            key={entry.path}
                                            className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-muted/40"
                                        >
                                            <button
                                                type="button"
                                                onClick={() => entry.isDir && setCurrentDir(entry.path)}
                                                className={`flex min-w-0 flex-1 items-center gap-2.5 text-left ${
                                                    entry.isDir ? "cursor-pointer" : "cursor-default"
                                                }`}
                                            >
                                                {entry.isDir ? (
                                                    <Folder className="h-4 w-4 shrink-0 text-amber-500 fill-amber-500/20" />
                                                ) : (
                                                    <FileIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                                                )}
                                                <div className="min-w-0 flex-1">
                                                    <div className="truncate text-xs font-medium">{entry.name}</div>
                                                    <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                                                        {!entry.isDir && <span>{formatBytes(entry.size)}</span>}
                                                        {entry.modifiedAt && <span>{formatDate(entry.modifiedAt)}</span>}
                                                    </div>
                                                </div>
                                            </button>

                                            <div className="flex items-center gap-1 shrink-0">
                                                {!entry.isDir && (
                                                    <a
                                                        href={downloadHref}
                                                        download={entry.name}
                                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                                                        title="Tải về máy tính"
                                                    >
                                                        <Download className="h-3.5 w-3.5" />
                                                    </a>
                                                )}
                                                {!isProtected && (
                                                    <Button
                                                        variant="ghost"
                                                        size="icon"
                                                        className="h-7 w-7 text-destructive hover:text-destructive"
                                                        title="Xóa"
                                                        disabled={isBusy}
                                                        onClick={() => void handleDeleteFile(entry)}
                                                    >
                                                        <Trash2 className="h-3.5 w-3.5" />
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
