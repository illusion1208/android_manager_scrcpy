import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Smartphone } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import DeviceDetail from "./DeviceDetail";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { readPref, writePref } from "@/lib/preferences";

type QualityLevel = 'low' | 'medium' | 'high' | 'ultra';

const QUALITY_LABELS: Record<QualityLevel, string> = {
    low: 'Low (1Mbps/24fps)',
    medium: 'Medium (4Mbps/30fps)',
    high: 'High (8Mbps/60fps)',
    ultra: 'Ultra (16Mbps/60fps)',
};

function isLocalBrowserHost(): boolean {
    const h = window.location.hostname.trim().toLowerCase();
    return (
        h === 'localhost' ||
        h === '127.0.0.1' ||
        h.startsWith('192.168.') ||
        h.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) ||
        /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(h)
    );
}

function computeRecommendedQuality(isLan: boolean, deviceCount: number): QualityLevel {
    if (isLan) {
        if (deviceCount <= 2) return 'high';
        if (deviceCount <= 4) return 'medium';
        return 'low';
    }
    return deviceCount <= 1 ? 'medium' : 'low';
}

function getGridClass(count: number) {
    if (count <= 1) {
        return "grid-cols-1";
    }

    if (count === 2) {
        return "grid-cols-1 xl:grid-cols-2";
    }

    if (count <= 4) {
        return "grid-cols-1 lg:grid-cols-2";
    }

    if (count <= 6) {
        return "grid-cols-1 md:grid-cols-2 2xl:grid-cols-3";
    }

    return "grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4";
}

export default function MultiDeviceView() {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const [syncTapEnabled, setSyncTapEnabled] = useState<boolean>(() => readPref("amc.multi.syncTap", true));
    const [syncControlsEnabled, setSyncControlsEnabled] = useState<boolean>(() => readPref("amc.multi.syncControls", true));
    const [isLanNetwork, setIsLanNetwork] = useState<boolean>(() => isLocalBrowserHost());
    const [qualityOverride, setQualityOverride] = useState<'auto' | QualityLevel>(() =>
        readPref<'auto' | QualityLevel>("amc.multi.quality", "auto"),
    );

    useEffect(() => {
        writePref("amc.multi.syncTap", syncTapEnabled);
    }, [syncTapEnabled]);

    useEffect(() => {
        writePref("amc.multi.syncControls", syncControlsEnabled);
    }, [syncControlsEnabled]);

    useEffect(() => {
        writePref("amc.multi.quality", qualityOverride);
    }, [qualityOverride]);
    const syncAdaptersRef = useState(() => new Map<string, {
        injectNormalizedTouch: (action: number, normalizedX: number, normalizedY: number) => void;
        triggerControlAction: (payload: { type: 'key' | 'screen_power'; keyCode?: number; screenPowerMode?: number }) => void;
    }>())[0];

    const serials = useMemo(() => {
        const fromRepeatedParams = searchParams
            .getAll("serial")
            .map((value) => value.trim())
            .filter(Boolean);

        const fromCsv = (searchParams.get("serials") ?? "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean);

        return Array.from(new Set([...fromRepeatedParams, ...fromCsv]));
    }, [searchParams]);

    useEffect(() => {
        if (isLocalBrowserHost()) {
            setIsLanNetwork(true);
            return;
        }
        let cancelled = false;
        fetch("/api/devices/network-check")
            .then((r) => (r.ok ? r.json() : null))
            .then((data: { isHome?: boolean } | null) => {
                if (!cancelled && typeof data?.isHome === "boolean") {
                    setIsLanNetwork(data.isHome);
                }
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
    }, []);

    const recommendedQuality = useMemo(
        () => computeRecommendedQuality(isLanNetwork, Math.max(1, serials.length)),
        [isLanNetwork, serials.length],
    );
    const effectiveQuality: QualityLevel = qualityOverride === 'auto' ? recommendedQuality : qualityOverride;

    const [masterSerial, setMasterSerial] = useState<string>(() => readPref("amc.multi.masterSerial", ""));
    const [displayNames, setDisplayNames] = useState<Record<string, string>>({});

    useEffect(() => {
        writePref("amc.multi.masterSerial", masterSerial);
    }, [masterSerial]);

    useEffect(() => {
        let cancelled = false;
        void Promise.all([
            fetch("/api/redroid/instances").then((r) => (r.ok ? r.json() : null)).catch(() => null),
            fetch("/api/devices/aliases").then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]).then(([redroidData, aliasData]) => {
            if (cancelled) return;
            const names: Record<string, string> = {};
            if (redroidData?.success && Array.isArray(redroidData.instances)) {
                for (const inst of redroidData.instances as Array<{ name: string; adbSerial?: string | null }>) {
                    if (inst.adbSerial && inst.name) {
                        names[inst.adbSerial] = inst.name;
                    }
                }
            }
            if (aliasData?.success && aliasData.aliases) {
                for (const [k, v] of Object.entries(aliasData.aliases as Record<string, string>)) {
                    if (v) names[k] = v;
                }
            }
            setDisplayNames(names);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        if (serials.length === 0) {
            setMasterSerial("");
            return;
        }

        if (masterSerial && !serials.includes(masterSerial)) {
            setMasterSerial("");
        }
    }, [masterSerial, serials]);

    const handleLiveTouchEvent = useCallback((payload: {
        serial: string;
        action: number;
        pointerX: number;
        pointerY: number;
        videoWidth: number;
        videoHeight: number;
    }) => {
        if (!syncTapEnabled) {
            return;
        }

        if (masterSerial && payload.serial !== masterSerial) {
            return;
        }

        if (![0, 1, 2].includes(payload.action) || payload.videoWidth <= 0 || payload.videoHeight <= 0) {
            return;
        }

        const normalizedX = Math.max(0, Math.min(1, payload.pointerX / payload.videoWidth));
        const normalizedY = Math.max(0, Math.min(1, payload.pointerY / payload.videoHeight));

        for (const serial of serials) {
            if (serial === payload.serial) {
                continue;
            }
            syncAdaptersRef.get(serial)?.injectNormalizedTouch(payload.action, normalizedX, normalizedY);
        }
    }, [masterSerial, serials, syncAdaptersRef, syncTapEnabled]);

    const handleControlAction = useCallback((payload: {
        serial: string;
        type: 'key' | 'screen_power';
        keyCode?: number;
        screenPowerMode?: number;
    }) => {
        if (!syncControlsEnabled) {
            return;
        }

        if (masterSerial && payload.serial !== masterSerial) {
            return;
        }

        for (const serial of serials) {
            if (serial === payload.serial) {
                continue;
            }
            syncAdaptersRef.get(serial)?.triggerControlAction({
                type: payload.type,
                keyCode: payload.keyCode,
                screenPowerMode: payload.screenPowerMode,
            });
        }
    }, [masterSerial, serials, syncAdaptersRef, syncControlsEnabled]);

    const registerSyncAdapter = useCallback((serial: string, adapter: {
        injectNormalizedTouch: (action: number, normalizedX: number, normalizedY: number) => void;
        triggerControlAction: (payload: { type: 'key' | 'screen_power'; keyCode?: number; screenPowerMode?: number }) => void;
    } | null) => {
        if (adapter) {
            syncAdaptersRef.set(serial, adapter);
        } else {
            syncAdaptersRef.delete(serial);
        }
    }, [syncAdaptersRef]);

    return (
        <div className="h-[100dvh] w-full overflow-hidden bg-muted/20 p-2 md:p-3">
            <div className="flex h-full flex-col gap-2 md:gap-3">
                <div className="flex items-center justify-between gap-3 rounded-lg border bg-background px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                        <Button variant="ghost" size="icon" onClick={() => navigate("/")}>
                            <ArrowLeft className="h-4 w-4" />
                        </Button>
                        <div className="min-w-0">
                            <div className="font-medium">Multi Device Control</div>
                            <div className="text-xs text-muted-foreground">
                                {serials.length} thiết bị · {isLanNetwork ? "Mạng LAN" : "Mạng từ xa"} · Chất lượng:{" "}
                                <strong>{QUALITY_LABELS[effectiveQuality]}</strong>
                                {qualityOverride === 'auto' ? " (Tự động)" : " (Thủ công)"}
                            </div>
                        </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                        <div className="flex items-center gap-2 rounded-md border px-3 py-1.5">
                            <span className="text-xs font-medium">Quality</span>
                            <select
                                value={qualityOverride}
                                onChange={(e) => setQualityOverride(e.target.value as 'auto' | QualityLevel)}
                                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                                title="Chất lượng stream chung cho tất cả thiết bị"
                            >
                                <option value="auto">Auto ({QUALITY_LABELS[recommendedQuality]})</option>
                                <option value="ultra">{QUALITY_LABELS.ultra}</option>
                                <option value="high">{QUALITY_LABELS.high}</option>
                                <option value="medium">{QUALITY_LABELS.medium}</option>
                                <option value="low">{QUALITY_LABELS.low}</option>
                            </select>
                        </div>
                        <div className="flex items-center gap-2 rounded-md border px-3 py-1.5">
                            <span className="text-xs font-medium">Master</span>
                            <select
                                value={masterSerial}
                                onChange={(e) => setMasterSerial(e.target.value)}
                                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                            >
                                <option value="">Any device</option>
                                {serials.map((serial) => (
                                    <option key={serial} value={serial}>
                                        {displayNames[serial] ? `${displayNames[serial]} (${serial})` : serial}
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div className="flex items-center gap-2 rounded-md border px-3 py-1.5">
                            <span className="text-xs font-medium">Sync Touch</span>
                            <Switch checked={syncTapEnabled} onCheckedChange={setSyncTapEnabled} />
                        </div>
                        <div className="flex items-center gap-2 rounded-md border px-3 py-1.5">
                            <span className="text-xs font-medium">Sync Controls</span>
                            <Switch checked={syncControlsEnabled} onCheckedChange={setSyncControlsEnabled} />
                        </div>
                    </div>
                </div>

                {serials.length === 0 ? (
                    <Card className="flex-1">
                        <CardHeader>
                            <CardTitle>No Devices Selected</CardTitle>
                            <CardDescription>Select devices from the main list, then use Open Selected.</CardDescription>
                        </CardHeader>
                        <CardContent>
                            <Button onClick={() => navigate("/")}>Back to Device List</Button>
                        </CardContent>
                    </Card>
                ) : (
                    <div className={`grid min-h-0 flex-1 gap-2 md:gap-3 ${getGridClass(serials.length)}`} style={{ gridAutoRows: "minmax(0, 1fr)" }}>
                        {serials.map((serial) => (
                            <div key={serial} className="min-h-0 overflow-hidden rounded-lg border bg-background shadow-sm">
                                <div className="flex h-full min-h-0 flex-col">
                                    <div className="flex items-center gap-2 border-b px-3 py-2">
                                        <Smartphone className="h-4 w-4 text-muted-foreground shrink-0" />
                                        {displayNames[serial] && (
                                            <span className="text-xs font-semibold truncate">{displayNames[serial]}</span>
                                        )}
                                        <code className="truncate text-xs text-muted-foreground">{serial}</code>
                                    </div>
                                    <div className="min-h-0 flex-1">
                                        <DeviceDetail
                                            serialOverride={serial}
                                            embedded
                                            autoQuality={false}
                                            defaultQuality={effectiveQuality}
                                            onLiveTouchEvent={handleLiveTouchEvent}
                                            onControlAction={handleControlAction}
                                            registerSyncAdapter={registerSyncAdapter}
                                        />
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
