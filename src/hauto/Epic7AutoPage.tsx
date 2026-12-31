import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
    AlertCircle,
    ArrowLeft,
    Bot,
    CheckCircle2,
    FileCode2,
    Pause,
    Play,
    Plus,
    RefreshCw,
    RotateCcw,
    Save,
    ScanEye,
    Settings2,
    Shield,
    Smartphone,
    Square,
    Trash2,
} from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Checkbox } from "../components/ui/checkbox";
import { Spinner } from "../components/ui/spinner";
import type { DeviceBasicInfo } from "../types/device.types";
import type { HautoRun } from "./DeviceAutoDrawer";
import { readPref, writePref } from "../lib/preferences";

type EngineHealth = {
    status: string;
    opencv: string;
    workflowsCount: number;
    imagesCount: number;
    heroesCount: number;
    activeRuns: number;
};

type WorkflowSummary = {
    name: string;
    filename: string;
    sizeBytes: number;
    updatedAt: string;
};

type DailyHistoryOverview = {
    cycleKey: string;
    resetHour: number;
    summary: string;
    tasks: {
        shop_daily_energy: string[];
        pet_summon: string[];
        guild_daily: string[];
    };
};

type ArenaMetaRule = {
    Id: string;
    Enabled: boolean;
    Name: string;
    ProfileScope: string;
    MatchMode: "Any" | "All";
    Heroes: string[];
    Action: "Skip" | "UseTeam";
    TeamSlot: number;
};

type ArenaMetaConfig = {
    Version: number;
    Enabled: boolean;
    DefaultTeamSlot: number;
    SkipTakesPriority: boolean;
    HeroMatchThreshold: number;
    HeroMatchMinMargin: number;
    OnlyFreeRefresh: boolean;
    MaxRefreshesPerRun: number;
    Rules: ArenaMetaRule[];
};

type VisionSettings = {
    enableVisionAi: boolean;
    visionApiBaseUrl: string;
    visionModel: string;
    visionApiKey: string;
    visionApiKeySet?: boolean;
    visionTimeoutSec: number;
};

type TabKey = "control" | "arena" | "workflows" | "settings";

export default function Epic7AutoPage() {
    const navigate = useNavigate();
    const [tab, setTab] = useState<TabKey>(() => readPref<TabKey>("amc.hauto.activeTab", "control"));

    // Live devices & naming
    const [devices, setDevices] = useState<DeviceBasicInfo[]>([]);
    const [redroidNames, setRedroidNames] = useState<Record<string, string>>({});
    const [aliases, setAliases] = useState<Record<string, string>>({});

    // Engine state
    const [health, setHealth] = useState<EngineHealth | null>(null);
    const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
    const [runs, setRuns] = useState<HautoRun[]>([]);
    const [focusedSerial, setFocusedSerial] = useState<string | null>(() => readPref<string | null>("amc.hauto.focusedSerial", null));
    const [focusedRunDetail, setFocusedRunDetail] = useState<HautoRun | null>(null);
    const [selectedWfBySerial, setSelectedWfBySerial] = useState<Record<string, string>>(() =>
        readPref<Record<string, string>>("amc.hauto.workflowBySerial", {}),
    );
    const [batchWorkflow, setBatchWorkflow] = useState<string>(() => readPref("amc.hauto.batchWorkflow", "DailyAuto"));
    const [dailyHistory, setDailyHistory] = useState<DailyHistoryOverview | null>(null);
    const [detectMsgBySerial, setDetectMsgBySerial] = useState<Record<string, string>>({});

    // Arena Meta Rules state
    const [arenaConfig, setArenaConfig] = useState<ArenaMetaConfig | null>(null);
    const [heroes, setHeroes] = useState<Array<{ code: string; name: string }>>([]);
    const [newRuleName, setNewRuleName] = useState("");
    const [newRuleHeroes, setNewRuleHeroes] = useState("");
    const [newRuleAction, setNewRuleAction] = useState<"Skip" | "UseTeam">("Skip");
    const [newRuleMatchMode, setNewRuleMatchMode] = useState<"Any" | "All">("Any");
    const [newRuleTeamSlot, setNewRuleTeamSlot] = useState(1);
    const [newRuleScope, setNewRuleScope] = useState("*");

    // Workflow editor state
    const [editingWfName, setEditingWfName] = useState<string>(() => readPref("amc.hauto.editingWorkflow", "DailyAuto"));

    useEffect(() => {
        writePref("amc.hauto.activeTab", tab);
    }, [tab]);

    useEffect(() => {
        writePref("amc.hauto.batchWorkflow", batchWorkflow);
    }, [batchWorkflow]);

    useEffect(() => {
        writePref("amc.hauto.workflowBySerial", selectedWfBySerial);
    }, [selectedWfBySerial]);

    useEffect(() => {
        writePref("amc.hauto.editingWorkflow", editingWfName);
    }, [editingWfName]);

    useEffect(() => {
        if (focusedSerial) {
            writePref("amc.hauto.focusedSerial", focusedSerial);
        }
    }, [focusedSerial]);
    const [editingWfContent, setEditingWfContent] = useState("");
    const [wfLoading, setWfLoading] = useState(false);

    // Settings state
    const [settings, setSettings] = useState<VisionSettings>({
        enableVisionAi: false,
        visionApiBaseUrl: "",
        visionModel: "",
        visionApiKey: "",
        visionTimeoutSec: 25,
    });

    // Global banner
    const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const pollTimerRef = useRef<number | null>(null);

    const flash = useCallback((kind: "success" | "error", text: string) => {
        setNotice({ kind, text });
        if (kind === "success") {
            window.setTimeout(() => {
                setNotice((cur) => (cur?.text === text ? null : cur));
            }, 4000);
        }
    }, []);

    // Live ADB devices WebSocket
    useEffect(() => {
        const ws = new WebSocket(
            `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/api/adb/devices`,
        );
        ws.addEventListener("message", ({ data }) => {
            try {
                const list = JSON.parse(data) as DeviceBasicInfo[];
                setDevices(Array.isArray(list) ? list : []);
            } catch {
                // ignore
            }
        });
        return () => ws.close();
    }, []);

    const fetchOverview = useCallback(async () => {
        try {
            const [hRes, wfRes, rRes, dRes, redroidRes, aliasRes] = await Promise.all([
                fetch("/api/hauto/health"),
                fetch("/api/hauto/workflows"),
                fetch("/api/hauto/runs"),
                fetch("/api/hauto/daily-history"),
                fetch("/api/redroid/instances"),
                fetch("/api/devices/aliases"),
            ]);
            if (hRes.ok) {
                setHealth(await hRes.json() as EngineHealth);
            }
            if (wfRes.ok) {
                const wData = await wfRes.json() as { workflows?: WorkflowSummary[] };
                setWorkflows(wData.workflows ?? []);
            }
            if (rRes.ok) {
                const rData = await rRes.json() as { runs?: HautoRun[] };
                setRuns(rData.runs ?? []);
            }
            if (dRes.ok) {
                const dData = await dRes.json() as DailyHistoryOverview;
                setDailyHistory(dData);
            }
            if (redroidRes.ok) {
                const rd = await redroidRes.json() as { instances?: Array<{ name: string; adbSerial?: string | null }> };
                const map: Record<string, string> = {};
                for (const inst of rd.instances ?? []) {
                    if (inst.adbSerial) map[inst.adbSerial] = inst.name;
                }
                setRedroidNames(map);
            }
            if (aliasRes.ok) {
                const al = await aliasRes.json() as { aliases?: Record<string, string> };
                setAliases(al.aliases ?? {});
            }
        } catch {
            // ignore transient errors
        }
    }, []);

    const fetchFocusedDetail = useCallback(async (serial: string | null) => {
        if (!serial) {
            setFocusedRunDetail(null);
            return;
        }
        try {
            const res = await fetch(`/api/hauto/runs/${encodeURIComponent(serial)}`);
            if (!res.ok) return;
            const data = await res.json() as { run?: HautoRun | null };
            setFocusedRunDetail(data.run ?? null);
        } catch {
            // ignore
        }
    }, []);

    useEffect(() => {
        void fetchOverview();
        pollTimerRef.current = window.setInterval(() => {
            void fetchOverview();
            if (focusedSerial) {
                void fetchFocusedDetail(focusedSerial);
            }
        }, 2000);
        return () => {
            if (pollTimerRef.current !== null) {
                window.clearInterval(pollTimerRef.current);
                pollTimerRef.current = null;
            }
        };
    }, [fetchOverview, fetchFocusedDetail, focusedSerial]);

    // Load Arena Rules + Heroes when switching to Arena tab
    useEffect(() => {
        if (tab !== "arena") return;
        void (async () => {
            const [rRes, hRes] = await Promise.all([
                fetch("/api/hauto/arena-rules"),
                heroes.length === 0 ? fetch("/api/hauto/heroes") : Promise.resolve(null),
            ]);
            if (rRes.ok) {
                const data = await rRes.json() as { config?: ArenaMetaConfig };
                if (data.config) setArenaConfig(data.config);
            }
            if (hRes && hRes.ok) {
                const data = await hRes.json() as { heroes?: Array<{ code: string; name: string }> };
                setHeroes(data.heroes ?? []);
            }
        })();
    }, [tab, heroes.length]);

    // Load Workflow content when switching to Workflows tab or changing selection
    const loadWorkflowText = useCallback(async (name: string) => {
        setWfLoading(true);
        try {
            const res = await fetch(`/api/hauto/workflows/${encodeURIComponent(name)}`);
            const data = await res.json().catch(() => null) as { success?: boolean; content?: string; detail?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.detail || `HTTP ${res.status}`);
            }
            setEditingWfContent(data.content ?? "");
        } catch (err) {
            flash("error", err instanceof Error ? err.message : "Không tải được nội dung workflow");
        } finally {
            setWfLoading(false);
        }
    }, [flash]);

    useEffect(() => {
        if (tab === "workflows" && editingWfName) {
            void loadWorkflowText(editingWfName);
        }
    }, [tab, editingWfName, loadWorkflowText]);

    // Load Vision AI settings when opening Settings tab
    useEffect(() => {
        if (tab !== "settings") return;
        void fetch("/api/hauto/settings")
            .then((r) => (r.ok ? r.json() : null))
            .then((data: { settings?: VisionSettings } | null) => {
                if (data?.settings) setSettings(data.settings);
            });
    }, [tab]);

    const onlineDevices = useMemo(
        () => devices.filter((d) => (d.transportId ?? -1) >= 0 && d.state === "device"),
        [devices],
    );

    useEffect(() => {
        if (!focusedSerial && onlineDevices.length > 0) {
            setFocusedSerial(onlineDevices[0].serial);
        }
    }, [focusedSerial, onlineDevices]);

    const runBySerial = useMemo(() => {
        const map: Record<string, HautoRun> = {};
        for (const r of runs) {
            map[r.serial] = r;
        }
        return map;
    }, [runs]);

    const displayNameFor = useCallback(
        (serial: string, model?: string) => aliases[serial] || redroidNames[serial] || model || serial,
        [aliases, redroidNames],
    );

    // ---- Control actions ----
    const startDeviceWorkflow = async (serial: string, workflow: string) => {
        setBusy(true);
        try {
            const dev = onlineDevices.find((d) => d.serial === serial);
            const res = await fetch("/api/hauto/runs/start", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    serial,
                    workflow,
                    profileName: displayNameFor(serial, dev?.model),
                }),
            });
            const data = await res.json().catch(() => null) as { success?: boolean; detail?: string; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.detail || data?.error || `HTTP ${res.status}`);
            }
            setFocusedSerial(serial);
            flash("success", `Đã chạy ${workflow} trên ${displayNameFor(serial, dev?.model)}`);
            await Promise.all([fetchOverview(), fetchFocusedDetail(serial)]);
        } catch (err) {
            flash("error", err instanceof Error ? err.message : "Khởi chạy thất bại");
        } finally {
            setBusy(false);
        }
    };

    const runDeviceAction = async (serial: string, action: "pause" | "resume" | "stop") => {
        setBusy(true);
        try {
            await fetch(`/api/hauto/runs/${encodeURIComponent(serial)}/${action}`, { method: "POST" });
            await Promise.all([fetchOverview(), fetchFocusedDetail(serial)]);
        } finally {
            setBusy(false);
        }
    };

    const startAllOnline = async () => {
        if (onlineDevices.length === 0) return;
        setBusy(true);
        try {
            for (const dev of onlineDevices) {
                await fetch("/api/hauto/runs/start", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        serial: dev.serial,
                        workflow: batchWorkflow,
                        profileName: displayNameFor(dev.serial, dev.model),
                    }),
                });
            }
            flash("success", `Đã khởi chạy ${batchWorkflow} trên ${onlineDevices.length} thiết bị`);
            await fetchOverview();
        } catch (err) {
            flash("error", err instanceof Error ? err.message : "Lỗi chạy hàng loạt");
        } finally {
            setBusy(false);
        }
    };

    const stopAllRuns = async () => {
        setBusy(true);
        try {
            await fetch("/api/hauto/runs/stop-all", { method: "POST" });
            flash("success", "Đã dừng toàn bộ workflow đang chạy");
            await Promise.all([fetchOverview(), fetchFocusedDetail(focusedSerial)]);
        } finally {
            setBusy(false);
        }
    };

    const detectDeviceScreen = async (serial: string) => {
        setDetectMsgBySerial((prev) => ({ ...prev, [serial]: "Đang chụp..." }));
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
            if (!res.ok || !data?.success) throw new Error(data?.detail || `HTTP ${res.status}`);
            setDetectMsgBySerial((prev) => ({
                ...prev,
                [serial]: `${data.screen} (${data.width}×${data.height})${data.screen === "Lobby" ? (data.arenaFlagsZero ? " · Cờ 0/5" : " · Còn cờ") : ""}`,
            }));
        } catch (err) {
            setDetectMsgBySerial((prev) => ({
                ...prev,
                [serial]: `Lỗi: ${err instanceof Error ? err.message : String(err)}`,
            }));
        }
    };

    const resetDailyHistory = async () => {
        if (!window.confirm("Xóa toàn bộ lịch sử DailyAuto hôm nay để chạy lại Shop/Pet/Guild?")) return;
        const res = await fetch("/api/hauto/daily-history", { method: "DELETE" });
        if (res.ok) {
            setDailyHistory(await res.json() as DailyHistoryOverview);
            flash("success", "Đã reset lịch sử DailyAuto");
        }
    };

    // ---- Arena Rules save ----
    const saveArenaConfig = async (cfg: ArenaMetaConfig) => {
        setBusy(true);
        try {
            const res = await fetch("/api/hauto/arena-rules", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(cfg),
            });
            const data = await res.json().catch(() => null) as { success?: boolean; config?: ArenaMetaConfig } | null;
            if (!res.ok || !data?.success || !data.config) throw new Error(`HTTP ${res.status}`);
            setArenaConfig(data.config);
            flash("success", "Đã lưu cấu hình Arena Meta Rules");
        } catch (err) {
            flash("error", err instanceof Error ? err.message : "Không lưu được Arena Rules");
        } finally {
            setBusy(false);
        }
    };

    const addArenaRule = () => {
        if (!arenaConfig) return;
        const heroList = newRuleHeroes
            .split(/[,;]+/)
            .map((s) => s.trim())
            .filter(Boolean);
        if (heroList.length === 0) {
            flash("error", "Nhập ít nhất 1 tên tướng (ví dụ: Lisette, Psyche)");
            return;
        }
        const nextRule: ArenaMetaRule = {
            Id: Math.random().toString(16).slice(2, 10),
            Enabled: true,
            Name: newRuleName.trim() || (newRuleAction === "Skip" ? `Né ${heroList[0]}` : `Team ${newRuleTeamSlot}`),
            ProfileScope: newRuleScope.trim() || "*",
            MatchMode: newRuleMatchMode,
            Heroes: heroList,
            Action: newRuleAction,
            TeamSlot: newRuleTeamSlot,
        };
        const updated = { ...arenaConfig, Rules: [...arenaConfig.Rules, nextRule] };
        setNewRuleName("");
        setNewRuleHeroes("");
        void saveArenaConfig(updated);
    };

    // ---- Workflow save ----
    const saveWorkflowText = async () => {
        setBusy(true);
        try {
            const res = await fetch(`/api/hauto/workflows/${encodeURIComponent(editingWfName)}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ content: editingWfContent }),
            });
            const data = await res.json().catch(() => null) as { success?: boolean; detail?: string; error?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.detail || data?.error || `HTTP ${res.status}`);
            }
            flash("success", `Đã lưu workflow ${editingWfName}.txt`);
            await fetchOverview();
        } catch (err) {
            flash("error", err instanceof Error ? err.message : "Lưu workflow thất bại");
        } finally {
            setBusy(false);
        }
    };

    // ---- Settings save ----
    const saveSettings = async () => {
        setBusy(true);
        try {
            const res = await fetch("/api/hauto/settings", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(settings),
            });
            const data = await res.json().catch(() => null) as { success?: boolean; settings?: VisionSettings } | null;
            if (!res.ok || !data?.success || !data.settings) throw new Error(`HTTP ${res.status}`);
            setSettings(data.settings);
            flash("success", "Đã lưu cài đặt Vision AI");
        } catch (err) {
            flash("error", err instanceof Error ? err.message : "Lưu cài đặt thất bại");
        } finally {
            setBusy(false);
        }
    };

    const workflowNames = useMemo(
        () => (workflows.length > 0 ? workflows.map((w) => w.name) : ["DailyAuto", "SecretShop", "SecretShop_Once", "Arena", "Arena_AutoPick", "Skip", "Skipnoauto"]),
        [workflows],
    );

    return (
        <div className="container mx-auto max-w-7xl p-4 md:p-6 space-y-4">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                    <Button variant="outline" size="icon" onClick={() => navigate("/")} title="Quay lại trang chủ">
                        <ArrowLeft className="h-4 w-4" />
                    </Button>
                    <div>
                        <h1 className="flex items-center gap-2 text-lg font-semibold md:text-xl">
                            <Bot className="h-5 w-5 text-indigo-500" />
                            Epic 7 Auto (H-Auto Engine)
                        </h1>
                        <p className="text-xs text-muted-foreground">
                            Tự động hóa 24/7 trên máy chủ Docker — OpenCV 1600×900 · DailyAuto · SecretShop · Arena · Skip
                        </p>
                    </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {health ? (
                        <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                            OpenCV {health.opencv} · {health.imagesCount} ảnh · {health.workflowsCount} workflows · {health.activeRuns} đang chạy
                        </Badge>
                    ) : (
                        <Badge variant="destructive">Engine chưa kết nối</Badge>
                    )}
                    <Button variant="outline" size="sm" onClick={() => void fetchOverview()}>
                        <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                        Làm mới
                    </Button>
                </div>
            </div>

            {/* Tabs */}
            <div className="flex flex-wrap items-center gap-1.5 border-b pb-2">
                <Button size="sm" variant={tab === "control" ? "default" : "ghost"} onClick={() => setTab("control")}>
                    <Bot className="mr-1.5 h-4 w-4" />
                    Điều khiển ({onlineDevices.length} máy)
                </Button>
                <Button size="sm" variant={tab === "arena" ? "default" : "ghost"} onClick={() => setTab("arena")}>
                    <Shield className="mr-1.5 h-4 w-4" />
                    Arena Meta Rules
                </Button>
                <Button size="sm" variant={tab === "workflows" ? "default" : "ghost"} onClick={() => setTab("workflows")}>
                    <FileCode2 className="mr-1.5 h-4 w-4" />
                    Workflows ({workflowNames.length})
                </Button>
                <Button size="sm" variant={tab === "settings" ? "default" : "ghost"} onClick={() => setTab("settings")}>
                    <Settings2 className="mr-1.5 h-4 w-4" />
                    Vision AI (Tùy chọn)
                </Button>
            </div>

            {/* Notice banner */}
            {notice && (
                <div
                    className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                        notice.kind === "success"
                            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                            : "border-destructive/50 bg-destructive/10 text-destructive"
                    }`}
                >
                    {notice.kind === "success" ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <AlertCircle className="h-4 w-4 shrink-0" />}
                    <span>{notice.text}</span>
                </div>
            )}

            {/* ==================== TAB 1: CONTROL ==================== */}
            {tab === "control" && (
                <div className="space-y-4">
                    {/* Batch bar + Daily History */}
                    <div className="grid gap-3 md:grid-cols-2">
                        <Card>
                            <CardContent className="p-4 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                                    <select
                                        value={batchWorkflow}
                                        onChange={(e) => setBatchWorkflow(e.target.value)}
                                        className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                                    >
                                        {workflowNames.map((wf) => (
                                            <option key={wf} value={wf}>{wf}</option>
                                        ))}
                                    </select>
                                    <Button
                                        size="sm"
                                        className="bg-indigo-600 text-white hover:bg-indigo-700"
                                        disabled={busy || onlineDevices.length === 0}
                                        onClick={() => void startAllOnline()}
                                    >
                                        <Play className="mr-1.5 h-3.5 w-3.5" />
                                        Chạy tất cả
                                    </Button>
                                    <Button size="sm" variant="destructive" disabled={busy} onClick={() => void stopAllRuns()}>
                                        <Square className="mr-1.5 h-3.5 w-3.5" />
                                        Dừng tất cả
                                    </Button>
                                </div>
                            </CardContent>
                        </Card>

                        <Card>
                            <CardContent className="p-4 flex flex-wrap items-center justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="text-xs font-medium">Lịch sử DailyAuto (reset 17:00)</div>
                                    <div className="text-[11px] text-muted-foreground truncate">
                                        {dailyHistory?.summary || "Đang tải..."}
                                    </div>
                                </div>
                                <Button size="sm" variant="outline" onClick={() => void resetDailyHistory()}>
                                    <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                                    Reset hôm nay
                                </Button>
                            </CardContent>
                        </Card>
                    </div>

                    {/* Devices + Logs split */}
                    <div className="grid gap-4 lg:grid-cols-5">
                        <div className="lg:col-span-3 space-y-3">
                            {onlineDevices.length === 0 ? (
                                <Card>
                                    <CardContent className="py-12 text-center text-sm text-muted-foreground">
                                        Chưa có thiết bị Android nào online. Vào <code>/redroid</code> để bật máy ảo.
                                    </CardContent>
                                </Card>
                            ) : (
                                onlineDevices.map((dev) => {
                                    const run = runBySerial[dev.serial];
                                    const isActive = run?.state === "running" || run?.state === "paused";
                                    const selectedWf = selectedWfBySerial[dev.serial] || run?.workflowName || "DailyAuto";
                                    const isFocused = focusedSerial === dev.serial;
                                    const counterEntries = Object.entries(run?.counters ?? {}).filter(([k]) => !k.startsWith("arena_team"));

                                    return (
                                        <Card
                                            key={dev.serial}
                                            className={isFocused ? "border-indigo-500/60 ring-1 ring-indigo-500/30" : ""}
                                            onClick={() => {
                                                setFocusedSerial(dev.serial);
                                                void fetchFocusedDetail(dev.serial);
                                            }}
                                        >
                                            <CardContent className="p-4 space-y-2.5">
                                                <div className="flex flex-wrap items-center justify-between gap-2">
                                                    <div className="min-w-0">
                                                        <div className="flex items-center gap-2">
                                                            <span className="font-semibold text-sm">{displayNameFor(dev.serial, dev.model)}</span>
                                                            <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{dev.serial}</code>
                                                            {run && (
                                                                <Badge
                                                                    variant={run.state === "running" ? "default" : run.state === "failed" ? "destructive" : "secondary"}
                                                                    className={run.state === "running" ? "bg-emerald-600 text-[10px]" : "text-[10px]"}
                                                                >
                                                                    {run.state}
                                                                </Badge>
                                                            )}
                                                        </div>
                                                        {detectMsgBySerial[dev.serial] && (
                                                            <div className="text-[11px] font-mono text-indigo-600 dark:text-indigo-400">
                                                                {detectMsgBySerial[dev.serial]}
                                                            </div>
                                                        )}
                                                    </div>

                                                    <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                                                        <select
                                                            value={selectedWf}
                                                            disabled={isActive}
                                                            onChange={(e) =>
                                                                setSelectedWfBySerial((prev) => ({ ...prev, [dev.serial]: e.target.value }))
                                                            }
                                                            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                                                        >
                                                            {workflowNames.map((wf) => (
                                                                <option key={wf} value={wf}>{wf}</option>
                                                            ))}
                                                        </select>

                                                        {!isActive ? (
                                                            <Button
                                                                size="sm"
                                                                className="bg-indigo-600 text-white hover:bg-indigo-700"
                                                                disabled={busy}
                                                                onClick={() => void startDeviceWorkflow(dev.serial, selectedWf)}
                                                            >
                                                                <Play className="mr-1 h-3.5 w-3.5" />
                                                                Chạy
                                                            </Button>
                                                        ) : (
                                                            <>
                                                                {run?.state === "running" ? (
                                                                    <Button size="icon" variant="outline" className="h-8 w-8" onClick={() => void runDeviceAction(dev.serial, "pause")} title="Tạm dừng">
                                                                        <Pause className="h-3.5 w-3.5 text-amber-600" />
                                                                    </Button>
                                                                ) : (
                                                                    <Button size="icon" variant="outline" className="h-8 w-8" onClick={() => void runDeviceAction(dev.serial, "resume")} title="Tiếp tục">
                                                                        <Play className="h-3.5 w-3.5 text-emerald-600" />
                                                                    </Button>
                                                                )}
                                                                <Button size="icon" variant="destructive" className="h-8 w-8" onClick={() => void runDeviceAction(dev.serial, "stop")} title="Dừng">
                                                                    <Square className="h-3.5 w-3.5" />
                                                                </Button>
                                                            </>
                                                        )}

                                                        <Button
                                                            size="icon"
                                                            variant="outline"
                                                            className="h-8 w-8"
                                                            title="Kiểm tra nhận diện màn hình"
                                                            onClick={() => void detectDeviceScreen(dev.serial)}
                                                        >
                                                            <ScanEye className="h-3.5 w-3.5" />
                                                        </Button>
                                                        <Button
                                                            size="icon"
                                                            variant="outline"
                                                            className="h-8 w-8"
                                                            title="Mở màn hình thiết bị"
                                                            onClick={() => navigate(`/device/${encodeURIComponent(dev.serial)}`)}
                                                        >
                                                            <Smartphone className="h-3.5 w-3.5" />
                                                        </Button>
                                                    </div>
                                                </div>

                                                {run && (
                                                    <div className="space-y-1.5 border-t pt-2 text-xs">
                                                        <div className="text-muted-foreground break-words">
                                                            <strong>{run.workflowName}:</strong> {run.status}
                                                        </div>
                                                        {counterEntries.length > 0 && (
                                                            <div className="flex flex-wrap gap-1.5">
                                                                {counterEntries.map(([k, v]) => (
                                                                    <span key={k} className="rounded bg-muted px-2 py-0.5 font-mono text-[11px]">
                                                                        {k}: <strong>{v}</strong>
                                                                    </span>
                                                                ))}
                                                            </div>
                                                        )}
                                                        {run.taskOutcomes.length > 0 && (
                                                            <div className="flex flex-wrap gap-1">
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
                                            </CardContent>
                                        </Card>
                                    );
                                })
                            )}
                        </div>

                        {/* Live Log Tail */}
                        <Card className="lg:col-span-2 flex flex-col max-h-[600px]">
                            <CardHeader className="py-3">
                                <CardTitle className="text-sm">
                                    Nhật ký: {focusedSerial ? displayNameFor(focusedSerial) : "Chưa chọn máy"}
                                </CardTitle>
                                <CardDescription className="text-xs">
                                    Bấm vào một thiết bị bên trái để theo dõi log chi tiết
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="flex-1 min-h-0 p-0">
                                <div className="h-[460px] overflow-y-auto bg-zinc-950 p-3 font-mono text-[11px] text-zinc-100 space-y-1 rounded-b-lg">
                                    {(focusedRunDetail?.logs ?? []).length === 0 ? (
                                        <div className="text-zinc-500">Chưa có log hoạt động.</div>
                                    ) : (
                                        (focusedRunDetail?.logs ?? []).slice(-120).map((entry, i) => (
                                            <div key={i} className="leading-snug break-words">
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
                            </CardContent>
                        </Card>
                    </div>
                </div>
            )}

            {/* ==================== TAB 2: ARENA META RULES ==================== */}
            {tab === "arena" && (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-base">Arena Meta Rules (Né tướng / Chọn đội Counter)</CardTitle>
                        <CardDescription>
                            Tự nhận diện chân dung 4 tướng phòng thủ đối thủ bằng OpenCV để tự Skip hoặc chọn Arena Team 1–9
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        {!arenaConfig ? (
                            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                                <Spinner className="h-4 w-4" /> Đang tải Arena Meta Rules...
                            </div>
                        ) : (
                            <>
                                <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4 rounded-lg border p-3">
                                    <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
                                        <Checkbox
                                            checked={arenaConfig.Enabled}
                                            onCheckedChange={(v) => setArenaConfig({ ...arenaConfig, Enabled: Boolean(v) })}
                                        />
                                        Bật nhận diện Arena Meta
                                    </label>
                                    <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
                                        <Checkbox
                                            checked={arenaConfig.OnlyFreeRefresh}
                                            onCheckedChange={(v) => setArenaConfig({ ...arenaConfig, OnlyFreeRefresh: Boolean(v) })}
                                        />
                                        Chỉ Refresh Free (chống tốn Gold)
                                    </label>
                                    <div className="space-y-1">
                                        <Label className="text-[11px]">Max Refresh / lượt</Label>
                                        <Input
                                            type="number"
                                            min={0}
                                            max={50}
                                            value={arenaConfig.MaxRefreshesPerRun}
                                            onChange={(e) => setArenaConfig({ ...arenaConfig, MaxRefreshesPerRun: Number(e.target.value) })}
                                            className="h-8 text-xs"
                                        />
                                    </div>
                                    <div className="space-y-1">
                                        <Label className="text-[11px]">Team mặc định (0=Giữ nguyên)</Label>
                                        <Input
                                            type="number"
                                            min={0}
                                            max={9}
                                            value={arenaConfig.DefaultTeamSlot}
                                            onChange={(e) => setArenaConfig({ ...arenaConfig, DefaultTeamSlot: Number(e.target.value) })}
                                            className="h-8 text-xs"
                                        />
                                    </div>
                                </div>

                                <div className="flex justify-end">
                                    <Button size="sm" disabled={busy} onClick={() => void saveArenaConfig(arenaConfig)}>
                                        <Save className="mr-1.5 h-3.5 w-3.5" />
                                        Lưu cài đặt chung
                                    </Button>
                                </div>

                                {/* Existing Rules */}
                                <div className="space-y-2">
                                    <div className="text-xs font-semibold">Danh sách luật ({arenaConfig.Rules.length})</div>
                                    {arenaConfig.Rules.length === 0 ? (
                                        <div className="rounded border border-dashed p-6 text-center text-xs text-muted-foreground">
                                            Chưa có luật nào. Thêm luật bên dưới (ví dụ: Né Lisette, Counter Psyche).
                                        </div>
                                    ) : (
                                        arenaConfig.Rules.map((rule) => (
                                            <div key={rule.Id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
                                                <div className="flex items-center gap-2.5 min-w-0">
                                                    <Checkbox
                                                        checked={rule.Enabled}
                                                        onCheckedChange={(v) => {
                                                            const updated = {
                                                                ...arenaConfig,
                                                                Rules: arenaConfig.Rules.map((r) => (r.Id === rule.Id ? { ...r, Enabled: Boolean(v) } : r)),
                                                            };
                                                            void saveArenaConfig(updated);
                                                        }}
                                                    />
                                                    <div className="min-w-0">
                                                        <div className="flex flex-wrap items-center gap-1.5">
                                                            <span className="font-semibold">{rule.Name || "Luật"}</span>
                                                            <Badge variant={rule.Action === "Skip" ? "destructive" : "default"} className="text-[10px]">
                                                                {rule.Action === "Skip" ? "SKIP" : `Team ${rule.TeamSlot}`}
                                                            </Badge>
                                                            <Badge variant="outline" className="text-[10px]">{rule.MatchMode}</Badge>
                                                            <span className="text-[11px] text-muted-foreground">Scope: {rule.ProfileScope}</span>
                                                        </div>
                                                        <div className="text-muted-foreground">Tướng: {rule.Heroes.join(", ")}</div>
                                                    </div>
                                                </div>
                                                <Button
                                                    size="icon"
                                                    variant="ghost"
                                                    className="h-7 w-7 text-destructive"
                                                    onClick={() => {
                                                        const updated = {
                                                            ...arenaConfig,
                                                            Rules: arenaConfig.Rules.filter((r) => r.Id !== rule.Id),
                                                        };
                                                        void saveArenaConfig(updated);
                                                    }}
                                                >
                                                    <Trash2 className="h-3.5 w-3.5" />
                                                </Button>
                                            </div>
                                        ))
                                    )}
                                </div>

                                {/* Add New Rule */}
                                <div className="rounded-lg border bg-muted/20 p-3 space-y-2.5">
                                    <div className="text-xs font-semibold">Thêm luật mới</div>
                                    <datalist id="e7-hero-suggestions">
                                        {heroes.map((h) => (
                                            <option key={h.code} value={h.name} />
                                        ))}
                                    </datalist>
                                    <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-5">
                                        <Input
                                            value={newRuleName}
                                            onChange={(e) => setNewRuleName(e.target.value)}
                                            placeholder="Tên luật (vd: Né Lisette)"
                                            className="h-8 text-xs"
                                        />
                                        <Input
                                            list="e7-hero-suggestions"
                                            value={newRuleHeroes}
                                            onChange={(e) => setNewRuleHeroes(e.target.value)}
                                            placeholder="Tên tướng (phân tách bằng dấu phẩy)"
                                            className="h-8 text-xs md:col-span-2"
                                        />
                                        <select
                                            value={newRuleAction}
                                            onChange={(e) => setNewRuleAction(e.target.value as "Skip" | "UseTeam")}
                                            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                                        >
                                            <option value="Skip">Bỏ qua (Skip)</option>
                                            <option value="UseTeam">Chọn Team</option>
                                        </select>
                                        {newRuleAction === "UseTeam" ? (
                                            <Input
                                                type="number"
                                                min={1}
                                                max={9}
                                                value={newRuleTeamSlot}
                                                onChange={(e) => setNewRuleTeamSlot(Number(e.target.value))}
                                                placeholder="Team 1..9"
                                                className="h-8 text-xs"
                                            />
                                        ) : (
                                            <select
                                                value={newRuleMatchMode}
                                                onChange={(e) => setNewRuleMatchMode(e.target.value as "Any" | "All")}
                                                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                                            >
                                                <option value="Any">Khớp bất kỳ (Any)</option>
                                                <option value="All">Khớp tất cả (All)</option>
                                            </select>
                                        )}
                                    </div>
                                    <div className="flex items-center justify-between gap-2">
                                        <Input
                                            value={newRuleScope}
                                            onChange={(e) => setNewRuleScope(e.target.value)}
                                            placeholder="Scope (* cho mọi máy)"
                                            className="h-8 w-52 text-xs"
                                        />
                                        <Button size="sm" disabled={busy} onClick={addArenaRule}>
                                            <Plus className="mr-1.5 h-3.5 w-3.5" />
                                            Thêm luật
                                        </Button>
                                    </div>
                                </div>
                            </>
                        )}
                    </CardContent>
                </Card>
            )}

            {/* ==================== TAB 3: WORKFLOWS EDITOR ==================== */}
            {tab === "workflows" && (
                <Card>
                    <CardHeader className="pb-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                                <CardTitle className="text-base">Trình chỉnh sửa H-Auto DSL Workflows</CardTitle>
                                <CardDescription>
                                    Chỉnh sửa trực tiếp kịch bản Python-like (kiểm tra cú pháp tự động trước khi lưu)
                                </CardDescription>
                            </div>
                            <div className="flex items-center gap-2">
                                <select
                                    value={editingWfName}
                                    onChange={(e) => setEditingWfName(e.target.value)}
                                    className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                                >
                                    {workflowNames.map((wf) => (
                                        <option key={wf} value={wf}>{wf}.txt</option>
                                    ))}
                                </select>
                                <Button size="sm" disabled={busy || wfLoading} onClick={() => void saveWorkflowText()}>
                                    <Save className="mr-1.5 h-3.5 w-3.5" />
                                    Lưu Workflow
                                </Button>
                            </div>
                        </div>
                    </CardHeader>
                    <CardContent>
                        {wfLoading ? (
                            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                                <Spinner className="h-4 w-4" /> Đang tải {editingWfName}.txt...
                            </div>
                        ) : (
                            <textarea
                                value={editingWfContent}
                                onChange={(e) => setEditingWfContent(e.target.value)}
                                className="min-h-[520px] w-full rounded-md border border-input bg-zinc-950 p-3 font-mono text-xs text-zinc-100 focus:outline-none focus:ring-1 focus:ring-ring"
                                spellCheck={false}
                            />
                        )}
                    </CardContent>
                </Card>
            )}

            {/* ==================== TAB 4: OPTIONAL VISION AI ==================== */}
            {tab === "settings" && (
                <Card className="max-w-2xl">
                    <CardHeader>
                        <CardTitle className="text-base">Vision AI Fallback (Tùy chọn)</CardTitle>
                        <CardDescription>
                            Mặc định tắt (chạy 100% OpenCV). Anh chỉ cần bật nếu muốn nối thêm endpoint OpenAI-compatible Vision (ví dụ 9router trên sv222) cho các bước AI phụ trong DailyAuto.
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
                            <Checkbox
                                checked={settings.enableVisionAi}
                                onCheckedChange={(v) => setSettings({ ...settings, enableVisionAi: Boolean(v) })}
                            />
                            Bật Vision AI Fallback
                        </label>
                        <div className="space-y-1.5">
                            <Label className="text-xs">API Base URL (chuẩn OpenAI `/v1`)</Label>
                            <Input
                                value={settings.visionApiBaseUrl}
                                onChange={(e) => setSettings({ ...settings, visionApiBaseUrl: e.target.value })}
                                placeholder="http://192.168.50.222:20128/v1"
                                className="text-xs font-mono"
                            />
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label className="text-xs">Model Vision</Label>
                                <Input
                                    value={settings.visionModel}
                                    onChange={(e) => setSettings({ ...settings, visionModel: e.target.value })}
                                    placeholder="gemini-2.5-flash"
                                    className="text-xs font-mono"
                                />
                            </div>
                            <div className="space-y-1.5">
                                <Label className="text-xs">Timeout (giây)</Label>
                                <Input
                                    type="number"
                                    min={5}
                                    max={120}
                                    value={settings.visionTimeoutSec}
                                    onChange={(e) => setSettings({ ...settings, visionTimeoutSec: Number(e.target.value) })}
                                    className="text-xs"
                                />
                            </div>
                        </div>
                        <div className="space-y-1.5">
                            <Label className="text-xs">
                                API Key {settings.visionApiKeySet ? "(đã lưu — để trống nếu giữ nguyên)" : "(tùy chọn)"}
                            </Label>
                            <Input
                                type="password"
                                value={settings.visionApiKey}
                                onChange={(e) => setSettings({ ...settings, visionApiKey: e.target.value })}
                                placeholder="sk-..."
                                className="text-xs font-mono"
                            />
                        </div>
                        <div className="flex justify-end">
                            <Button size="sm" disabled={busy} onClick={() => void saveSettings()}>
                                <Save className="mr-1.5 h-3.5 w-3.5" />
                                Lưu cài đặt
                            </Button>
                        </div>
                    </CardContent>
                </Card>
            )}
        </div>
    );
}
