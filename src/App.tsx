import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BrowserRouter as Router, Routes, Route, useNavigate } from 'react-router-dom'
import { Smartphone, AlertCircle, Plus, RefreshCw, Trash2, Server, LayoutGrid, Folder, Pencil, Check, X, Bot } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './components/ui/table'
import { Skeleton } from './components/ui/skeleton'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./components/ui/empty";
import { Button } from "@/components/ui/button.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from './components/ui/dialog';
import { Input } from './components/ui/input';
import { Label } from './components/ui/label';
import { Checkbox } from './components/ui/checkbox';
import type { DeviceBasicInfo } from './types/device.types';
import { APP_VERSION } from './version';
import { readPref, writePref } from './lib/preferences';

const DeviceDetail = lazy(() => import('./scrcpy/DeviceDetail'));
const MultiDeviceView = lazy(() => import('./scrcpy/MultiDeviceView'));
const RedroidManager = lazy(() => import('./redroid/RedroidManager'));
const Epic7AutoPage = lazy(() => import('./hauto/Epic7AutoPage'));

function RouteFallback() {
    return (
        <div className="min-h-screen bg-background p-4 md:p-6">
            <Card className="max-w-4xl mx-auto">
                <CardHeader>
                    <CardTitle>Loading page</CardTitle>
                    <CardDescription>Preparing the requested view.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                    <Skeleton className="h-8 w-48" />
                    <Skeleton className="h-48 w-full" />
                    <Skeleton className="h-24 w-full" />
                </CardContent>
            </Card>
        </div>
    );
}

function LazyRoute({ children }: { children: ReactNode }) {
    return (
        <Suspense fallback={<RouteFallback />}>
            {children}
        </Suspense>
    );
}

// Device status mapping
const getDeviceStateBadge = (state: string) => {
    const stateMap: Record<string, { variant: 'default' | 'secondary' | 'destructive' | 'outline', label: string }> = {
        'device': { variant: 'default', label: 'Online' },
        'offline': { variant: 'destructive', label: 'Offline' },
        'unauthorized': { variant: 'outline', label: 'Unauthorized' },
    };
    return stateMap[state] || { variant: 'secondary', label: state };
};

// Device List Component
function DeviceList() {
    const navigate = useNavigate();
    const [devices, setDevices] = useState<DeviceBasicInfo[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string>();
    const [dialogOpen, setDialogOpen] = useState(false);
    const [serialInput, setSerialInput] = useState('');
    const [pairAddressInput, setPairAddressInput] = useState('');
    const [pairCodeInput, setPairCodeInput] = useState('');
    const [connectBusy, setConnectBusy] = useState(false);
    const [pairBusy, setPairBusy] = useState(false);
    const [connectError, setConnectError] = useState<string | null>(null);
    const [selectedSerials, setSelectedSerials] = useState<string[]>(() => readPref<string[]>('amc.home.selectedSerials', []));
    const [reconnectingSerials, setReconnectingSerials] = useState<string[]>([]);
    const [redroidSummary, setRedroidSummary] = useState<{ running: number; total: number } | null>(null);
    const [activeAutoRuns, setActiveAutoRuns] = useState<number>(0);
    const [redroidBySerial, setRedroidBySerial] = useState<Record<string, { id: string; name: string; image: string; running: boolean }>>({});
    const [deviceAliases, setDeviceAliases] = useState<Record<string, string>>({});
    const [editingSerial, setEditingSerial] = useState<string | null>(null);
    const [editingNameValue, setEditingNameValue] = useState('');
    const [savingName, setSavingName] = useState(false);
    const reconnectCooldownRef = useRef<Map<string, number>>(new Map());

    useEffect(() => {
        let cancelled = false;
        fetch('/api/redroid/instances')
            .then((r) => (r.ok ? r.json() : null))
            .then((data: { success?: boolean; instances?: Array<{ id: string; name: string; image: string; running?: boolean; adbSerial?: string | null }> } | null) => {
                if (cancelled || !data?.success || !Array.isArray(data.instances)) return;
                const map: Record<string, { id: string; name: string; image: string; running: boolean }> = {};
                for (const inst of data.instances) {
                    if (inst.adbSerial) {
                        map[inst.adbSerial] = {
                            id: inst.id,
                            name: inst.name,
                            image: inst.image,
                            running: Boolean(inst.running),
                        };
                    }
                }
                setRedroidBySerial(map);
                setRedroidSummary({
                    running: data.instances.filter((i) => i.running).length,
                    total: data.instances.length,
                });
            })
            .catch(() => undefined);

        fetch('/api/devices/aliases')
            .then((r) => (r.ok ? r.json() : null))
            .then((data: { success?: boolean; aliases?: Record<string, string> } | null) => {
                if (cancelled || !data?.success || !data.aliases) return;
                setDeviceAliases(data.aliases);
            })
            .catch(() => undefined);

        fetch('/api/hauto/health')
            .then((r) => (r.ok ? r.json() : null))
            .then((data: { activeRuns?: number } | null) => {
                if (cancelled || typeof data?.activeRuns !== 'number') return;
                setActiveAutoRuns(data.activeRuns);
            })
            .catch(() => undefined);

        return () => {
            cancelled = true;
        };
    }, []);

    const startEditingName = (device: DeviceBasicInfo) => {
        const current = deviceAliases[device.serial] || redroidBySerial[device.serial]?.name || device.model || '';
        setEditingSerial(device.serial);
        setEditingNameValue(current);
    };

    const cancelEditingName = () => {
        setEditingSerial(null);
        setEditingNameValue('');
    };

    const saveEditingName = async (serial: string) => {
        setSavingName(true);
        try {
            const res = await fetch(`/api/devices/registered/${encodeURIComponent(serial)}/name`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: editingNameValue.trim() }),
            });
            const data = await res.json().catch(() => null) as { success?: boolean; name?: string | null; message?: string } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.message || `Không lưu được tên (HTTP ${res.status})`);
            }
            setDeviceAliases((prev) => {
                const next = { ...prev };
                if (data.name) {
                    next[serial] = data.name;
                } else {
                    delete next[serial];
                }
                return next;
            });
            setEditingSerial(null);
            setEditingNameValue('');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Không thể lưu tên thiết bị');
        } finally {
            setSavingName(false);
        }
    };

    useEffect(() => {
        let socket: WebSocket | null = null;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let reconnectAttempts = 0;
        let disposed = false;

        const clearReconnectTimer = () => {
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
        };

        const scheduleReconnect = () => {
            if (disposed) {
                return;
            }
            clearReconnectTimer();
            const baseDelay = Math.min(1000 * 2 ** reconnectAttempts, 15000);
            const jitter = Math.floor(Math.random() * 500);
            reconnectAttempts += 1;
            const delay = baseDelay + jitter;
            setError(`WebSocket disconnected, retrying in ${(delay / 1000).toFixed(1)}s...`);
            reconnectTimer = setTimeout(() => {
                connect();
            }, delay);
        };

        const connect = () => {
            if (disposed) {
                return;
            }
            clearReconnectTimer();

            try {
                socket = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/adb/devices`);

                socket.addEventListener('open', () => {
                    reconnectAttempts = 0;
                    setIsLoading(false);
                    setError(undefined);
                });

                socket.addEventListener('message', ({ data }) => {
                    try {
                        setDevices(JSON.parse(data));
                        setIsLoading(false);
                    } catch (err) {
                        setError('Failed to parse device data: ' + err);
                    }
                });

                socket.addEventListener('error', () => {
                    setIsLoading(false);
                });

                socket.addEventListener('close', () => {
                    if (disposed) {
                        return;
                    }
                    scheduleReconnect();
                });
            } catch (err) {
                setError('Could not establish WebSocket connection: ' + err);
                setIsLoading(false);
                scheduleReconnect();
            }
        };

        connect();

        return () => {
            disposed = true;
            clearReconnectTimer();
            socket?.close();
        };
    }, []);

    // Show all devices (no filtering)
    const filteredDevices = devices;
    const selectableDevices = useMemo(
        () => filteredDevices.filter((device) => (device.transportId ?? -1) >= 0 && device.state === 'device'),
        [filteredDevices]
    );
    const selectedSelectableCount = selectedSerials.filter((serial) => selectableDevices.some((device) => device.serial === serial)).length;
    const allSelectableSelected = selectableDevices.length > 0 && selectedSelectableCount === selectableDevices.length;

    useEffect(() => {
        if (devices.length === 0) return;
        setSelectedSerials((prev) => prev.filter((serial) => selectableDevices.some((device) => device.serial === serial)));
    }, [devices.length, selectableDevices]);

    useEffect(() => {
        writePref('amc.home.selectedSerials', selectedSerials);
    }, [selectedSerials]);

    const resetAddDeviceDialog = () => {
        setDialogOpen(false);
        setSerialInput('');
        setPairAddressInput('');
        setPairCodeInput('');
        setConnectError(null);
    };

    const isIpPortAddress = (value: string) => /^\s*[^:\s]+:\d+\s*$/.test(value);
    const isWirelessDevice = (device: DeviceBasicInfo) => isIpPortAddress(device.serial);
    const offlineWirelessDevices = useMemo(
        () => filteredDevices.filter((device) => isIpPortAddress(device.serial) && device.state !== 'device'),
        [filteredDevices],
    );

    const deleteRegisteredDevice = async (serial: string) => {
        if (!confirm(`Xóa thiết bị offline "${serial}" khỏi danh sách?`)) {
            return;
        }
        try {
            const res = await fetch(`/api/devices/registered/${encodeURIComponent(serial)}`, {
                method: 'DELETE',
            });
            if (!res.ok) {
                const data = await res.json().catch(() => null) as { message?: string } | null;
                throw new Error(data?.message || `Delete failed (${res.status})`);
            }
            setDevices((prev) => prev.filter((d) => !(d.serial === serial && (d.transportId ?? -1) < 0)));
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to delete device');
        }
    };

    const reconnectWirelessDevice = async (address: string, mode: 'manual' | 'auto' = 'manual') => {
        if (!isIpPortAddress(address) || reconnectingSerials.includes(address)) {
            return;
        }

        setReconnectingSerials((prev) => prev.includes(address) ? prev : [...prev, address]);
        reconnectCooldownRef.current.set(address, Date.now());

        try {
            const res = await fetch('/api/adb/wireless/connect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ address }),
            });
            const data = await res.json().catch(() => null) as { error?: string; success?: boolean } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `Reconnect failed (${res.status})`);
            }
        } catch (error) {
            if (mode === 'manual') {
                setError(error instanceof Error ? error.message : 'Reconnect failed');
            } else {
                console.warn(`Auto reconnect failed for ${address}:`, error);
            }
        } finally {
            setReconnectingSerials((prev) => prev.filter((serial) => serial !== address));
        }
    };

    const toggleSelectedDevice = (serial: string, checked: boolean) => {
        setSelectedSerials((prev) => {
            if (checked) {
                return prev.includes(serial) ? prev : [...prev, serial];
            }
            return prev.filter((item) => item !== serial);
        });
    };

    const handleToggleAllDevices = (checked: boolean) => {
        setSelectedSerials(checked ? selectableDevices.map((device) => device.serial) : []);
    };

    const handleOpenSelectedDevices = () => {
        if (selectedSerials.length === 0) {
            return;
        }

        const params = new URLSearchParams();
        for (const serial of selectedSerials) {
            params.append('serial', serial);
        }
        navigate(`/devices?${params.toString()}`);
    };

    const handleReconnectAllOfflineWireless = async () => {
        for (const device of offlineWirelessDevices) {
            await reconnectWirelessDevice(device.serial, 'manual');
        }
    };

    useEffect(() => {
        for (const device of offlineWirelessDevices.filter((item) => !reconnectingSerials.includes(item.serial))) {
            const lastAttemptAt = reconnectCooldownRef.current.get(device.serial) ?? 0;
            if (Date.now() - lastAttemptAt < 15000) {
                continue;
            }
            void reconnectWirelessDevice(device.serial, 'auto');
        }
    }, [offlineWirelessDevices, reconnectingSerials]);

    const handleDirectConnect = async () => {
        const address = serialInput.trim();
        if (!address) return;
        if (!isIpPortAddress(address)) {
            setConnectError('Connect Address must be in IP:PORT format, for example 192.168.1.20:39137');
            return;
        }

        setConnectBusy(true);
        setConnectError(null);
        try {
            const res = await fetch('/api/adb/wireless/connect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ address }),
            });
            const data = await res.json().catch(() => null) as { error?: string; success?: boolean } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `Connect failed (${res.status})`);
            }

            navigate(`/device/${encodeURIComponent(address)}`);
            resetAddDeviceDialog();
        } catch (error) {
            setConnectError(error instanceof Error ? error.message : 'Connect failed');
        } finally {
            setConnectBusy(false);
        }
    };

    const handlePairAndConnect = async () => {
        const pairAddress = pairAddressInput.trim();
        const pairingCode = pairCodeInput.trim();
        const connectAddress = serialInput.trim();
        if (!pairAddress || !pairingCode || !connectAddress) return;
        if (!isIpPortAddress(pairAddress)) {
            setConnectError('Pair Address must be IP:PAIR_PORT, for example 192.168.1.20:37099');
            return;
        }
        if (!isIpPortAddress(connectAddress)) {
            setConnectError('Connect Address must be IP:PORT, for example 192.168.1.20:39137');
            return;
        }

        setPairBusy(true);
        setConnectError(null);
        try {
            const res = await fetch('/api/adb/wireless/pair', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    pairAddress,
                    pairingCode,
                    connectAddress,
                }),
            });
            const data = await res.json().catch(() => null) as { error?: string; success?: boolean } | null;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || `Pair failed (${res.status})`);
            }

            navigate(`/device/${encodeURIComponent(connectAddress)}`);
            resetAddDeviceDialog();
        } catch (error) {
            setConnectError(error instanceof Error ? error.message : 'Pair failed');
        } finally {
            setPairBusy(false);
        }
    };

    return (
        <div className="container mx-auto p-6 max-w-7xl space-y-4">
            <Card>
                <CardHeader>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <CardTitle className="flex items-center gap-2">
                                <span>Device Management</span>
                                <span className="inline-flex rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
                                    {APP_VERSION}
                                </span>
                            </CardTitle>
                            <CardDescription>
                                ADB devices connected to the server
                            </CardDescription>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                size="sm"
                                className="bg-emerald-600 text-white hover:bg-emerald-700"
                                onClick={() => navigate('/redroid')}
                            >
                                <Server className="h-4 w-4 mr-2" />
                                Quản lý Redroid
                                {redroidSummary && (
                                    <span className="ml-1.5 rounded-full bg-white/20 px-1.5 py-0.2 text-[11px] font-semibold">
                                        {redroidSummary.running}/{redroidSummary.total}
                                    </span>
                                )}
                            </Button>
                            <Button
                                size="sm"
                                className="bg-indigo-600 text-white hover:bg-indigo-700"
                                onClick={() => navigate('/automation')}
                            >
                                <Bot className="h-4 w-4 mr-2" />
                                Epic 7 Auto
                                {activeAutoRuns > 0 && (
                                    <span className="ml-1.5 rounded-full bg-white/20 px-1.5 py-0.2 text-[11px] font-semibold">
                                        {activeAutoRuns}
                                    </span>
                                )}
                            </Button>
                            <Button
                                variant="outline"
                                size="sm"
                                disabled={offlineWirelessDevices.length === 0}
                                onClick={() => void handleReconnectAllOfflineWireless()}
                            >
                                <RefreshCw className="h-4 w-4 mr-2" />
                                Reconnect Offline Wi-Fi ({offlineWirelessDevices.length})
                            </Button>
                            <Button
                                variant="default"
                                size="sm"
                                disabled={selectedSerials.length === 0}
                                onClick={handleOpenSelectedDevices}
                            >
                                <Smartphone className="h-4 w-4 mr-2" />
                                Open Selected ({selectedSerials.length})
                            </Button>
                            <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
                                <DialogTrigger asChild>
                                    <Button variant="outline" size="sm">
                                        <Plus className="h-4 w-4 mr-2" />
                                        Add Device
                                    </Button>
                                </DialogTrigger>
                                <DialogContent>
                                <DialogHeader>
                                    <DialogTitle>Add Device</DialogTitle>
                                    <DialogDescription>
                                        Direct connect or pair Wireless Debugging from web.
                                    </DialogDescription>
                                </DialogHeader>
                                <div className="grid gap-4 py-4">
                                    <div className="grid gap-2">
                                        <Label htmlFor="serial">Connect Address (IP:PORT)</Label>
                                        <Input
                                            id="serial"
                                            placeholder="192.168.50.206:39137"
                                            value={serialInput}
                                            onChange={(e) => setSerialInput(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' && serialInput.trim()) {
                                                    void handleDirectConnect();
                                                }
                                            }}
                                        />
                                    </div>
                                    <div className="rounded-md border p-3 space-y-2">
                                        <p className="text-xs font-medium">Wireless Pair (Android 11+)</p>
                                        <div className="grid gap-2">
                                            <Label htmlFor="pairAddress" className="text-xs">Pair Address (IP:PAIR_PORT)</Label>
                                            <Input
                                                id="pairAddress"
                                                placeholder="192.168.50.206:36945"
                                                value={pairAddressInput}
                                                onChange={(e) => setPairAddressInput(e.target.value)}
                                            />
                                        </div>
                                        <div className="grid gap-2">
                                            <Label htmlFor="pairCode" className="text-xs">Pairing Code</Label>
                                            <Input
                                                id="pairCode"
                                                placeholder="123456"
                                                value={pairCodeInput}
                                                onChange={(e) => setPairCodeInput(e.target.value)}
                                            />
                                        </div>
                                    </div>
                                    {connectError && (
                                        <div className="rounded border border-destructive/50 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
                                            {connectError}
                                        </div>
                                    )}
                                </div>
                                <DialogFooter>
                                    <Button
                                        variant="outline"
                                        onClick={resetAddDeviceDialog}
                                        disabled={connectBusy || pairBusy}
                                    >
                                        Cancel
                                    </Button>
                                    <Button
                                        variant="outline"
                                        onClick={() => void handlePairAndConnect()}
                                        disabled={!serialInput.trim() || !pairAddressInput.trim() || !pairCodeInput.trim() || connectBusy || pairBusy}
                                    >
                                        {pairBusy ? 'Pairing...' : 'Pair + Connect'}
                                    </Button>
                                    <Button
                                        onClick={() => void handleDirectConnect()}
                                        disabled={!serialInput.trim() || connectBusy || pairBusy}
                                    >
                                        {connectBusy ? 'Connecting...' : 'Connect'}
                                    </Button>
                                </DialogFooter>
                                </DialogContent>
                            </Dialog>
                        </div>
                    </div>
                </CardHeader>
                <CardContent>
                    {isLoading ? (
                        <div className="space-y-2">
                            <Skeleton className="h-10 w-full" />
                            <Skeleton className="h-16 w-full" />
                            <Skeleton className="h-16 w-full" />
                            <Skeleton className="h-16 w-full" />
                        </div>
                    ) : error ? (
                        <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 flex items-center gap-2">
                            <AlertCircle className="h-4 w-4 text-destructive" />
                            <p className="text-sm text-destructive font-medium">{error}</p>
                        </div>
                    ) : filteredDevices && filteredDevices.length > 0 ? (
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-12 text-center">
                                        <Checkbox
                                            checked={allSelectableSelected}
                                            onCheckedChange={(checked) => handleToggleAllDevices(Boolean(checked))}
                                            aria-label="Select all online devices"
                                            disabled={selectableDevices.length === 0}
                                        />
                                    </TableHead>
                                    <TableHead>Tên / Instance</TableHead>
                                    <TableHead className="text-center">Actions</TableHead>
                                    <TableHead>Serial</TableHead>
                                    <TableHead className="text-center">Transport ID</TableHead>
                                    <TableHead className="text-center">Status</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {filteredDevices.map((device) => (
                                    <TableRow key={device.serial + device.transportId?.toString()}>
                                        <TableCell className="text-center">
                                            <Checkbox
                                                checked={selectedSerials.includes(device.serial)}
                                                onCheckedChange={(checked) => toggleSelectedDevice(device.serial, Boolean(checked))}
                                                aria-label={`Select ${device.model || device.serial}`}
                                                disabled={(device.transportId ?? -1) < 0 || device.state !== 'device'}
                                            />
                                        </TableCell>
                                        <TableCell className="font-medium">
                                            {editingSerial === device.serial ? (
                                                <div className="flex items-center gap-1 max-w-[260px]">
                                                    <Input
                                                        value={editingNameValue}
                                                        onChange={(e) => setEditingNameValue(e.target.value)}
                                                        placeholder={redroidBySerial[device.serial]?.name || device.model || 'Tên thiết bị'}
                                                        className="h-7 text-xs"
                                                        autoFocus
                                                        disabled={savingName}
                                                        onKeyDown={(e) => {
                                                            if (e.key === 'Enter') void saveEditingName(device.serial);
                                                            if (e.key === 'Escape') cancelEditingName();
                                                        }}
                                                    />
                                                    <Button
                                                        variant="ghost"
                                                        size="icon"
                                                        className="h-7 w-7 shrink-0 text-emerald-600 hover:text-emerald-700"
                                                        title="Lưu tên (để trống để về mặc định)"
                                                        disabled={savingName}
                                                        onClick={() => void saveEditingName(device.serial)}
                                                    >
                                                        <Check className="h-3.5 w-3.5" />
                                                    </Button>
                                                    <Button
                                                        variant="ghost"
                                                        size="icon"
                                                        className="h-7 w-7 shrink-0 text-muted-foreground"
                                                        title="Hủy"
                                                        disabled={savingName}
                                                        onClick={cancelEditingName}
                                                    >
                                                        <X className="h-3.5 w-3.5" />
                                                    </Button>
                                                </div>
                                            ) : (() => {
                                                const alias = deviceAliases[device.serial];
                                                const inst = redroidBySerial[device.serial];
                                                const primaryName = alias || inst?.name || device.model || 'Unknown Device';
                                                const subtitleParts: string[] = [];
                                                if (alias && inst?.name && inst.name !== alias) {
                                                    subtitleParts.push(inst.name);
                                                }
                                                if (device.model && device.model !== primaryName) {
                                                    subtitleParts.push(device.model);
                                                }
                                                return (
                                                    <div className="flex items-center gap-1.5 group">
                                                        <div className="min-w-0">
                                                            <div className="flex items-center gap-1.5">
                                                                <span className="truncate font-semibold">{primaryName}</span>
                                                                {inst && (
                                                                    <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal text-emerald-700 border-emerald-500/40 bg-emerald-500/10 dark:text-emerald-400">
                                                                        Redroid
                                                                    </Badge>
                                                                )}
                                                            </div>
                                                            {subtitleParts.length > 0 && (
                                                                <div className="text-[11px] font-normal text-muted-foreground truncate">
                                                                    {subtitleParts.join(' · ')}
                                                                </div>
                                                            )}
                                                        </div>
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            className="h-6 w-6 shrink-0 opacity-60 hover:opacity-100"
                                                            title="Đổi tên hiển thị"
                                                            onClick={() => startEditingName(device)}
                                                        >
                                                            <Pencil className="h-3 w-3" />
                                                        </Button>
                                                    </div>
                                                );
                                            })()}
                                        </TableCell>
                                        <TableCell className="text-center">
                                            <div className="flex items-center justify-center gap-1">
                                                <Button
                                                    variant="outline"
                                                    size="icon"
                                                    className="h-8 w-8"
                                                    disabled={(device.transportId ?? -1) < 0}
                                                    title={(device.transportId ?? -1) < 0 ? 'Device is not currently connected to ADB on the server' : 'Open device'}
                                                    onClick={() => navigate(`/device/${encodeURIComponent(device.serial)}`)}
                                                >
                                                    <Smartphone className="h-4 w-4" />
                                                </Button>
                                                <Button
                                                    variant="outline"
                                                    size="icon"
                                                    className="h-8 w-8 text-indigo-600 hover:text-indigo-700"
                                                    disabled={(device.transportId ?? -1) < 0 || device.state !== 'device'}
                                                    title="Epic 7 Auto (H-Auto)"
                                                    onClick={() => navigate(`/device/${encodeURIComponent(device.serial)}?panel=auto`)}
                                                >
                                                    <Bot className="h-4 w-4" />
                                                </Button>
                                                <Button
                                                    variant="outline"
                                                    size="icon"
                                                    className="h-8 w-8"
                                                    disabled={(device.transportId ?? -1) < 0 || device.state !== 'device'}
                                                    title="App Manager"
                                                    onClick={() => navigate(`/device/${encodeURIComponent(device.serial)}?panel=apps`)}
                                                >
                                                    <LayoutGrid className="h-4 w-4" />
                                                </Button>
                                                <Button
                                                    variant="outline"
                                                    size="icon"
                                                    className="h-8 w-8"
                                                    disabled={(device.transportId ?? -1) < 0 || device.state !== 'device'}
                                                    title="File Manager"
                                                    onClick={() => navigate(`/device/${encodeURIComponent(device.serial)}?panel=files`)}
                                                >
                                                    <Folder className="h-4 w-4" />
                                                </Button>
                                                {isWirelessDevice(device) && device.state !== 'device' && (
                                                    <Button
                                                        variant="outline"
                                                        size="icon"
                                                        className="h-8 w-8"
                                                        title="Reconnect wireless device"
                                                        onClick={() => void reconnectWirelessDevice(device.serial, 'manual')}
                                                        disabled={reconnectingSerials.includes(device.serial)}
                                                    >
                                                        <RefreshCw className={`h-4 w-4 ${reconnectingSerials.includes(device.serial) ? 'animate-spin' : ''}`} />
                                                    </Button>
                                                )}
                                                {(device.transportId ?? -1) < 0 && (
                                                    <Button
                                                        variant="outline"
                                                        size="icon"
                                                        className="h-8 w-8 text-destructive hover:text-destructive"
                                                        title="Remove offline device from saved list"
                                                        onClick={() => void deleteRegisteredDevice(device.serial)}
                                                    >
                                                        <Trash2 className="h-4 w-4" />
                                                    </Button>
                                                )}
                                            </div>
                                        </TableCell>
                                        <TableCell>
                                            <code className="text-xs bg-muted px-2 py-1 rounded">
                                                {device.serial}
                                            </code>
                                        </TableCell>
                                        <TableCell className="text-center text-muted-foreground">
                                            {device.transportId}
                                        </TableCell>
                                        <TableCell>
                                            <div className="flex items-center justify-center gap-1">
                                                <Badge className="size-2 rounded-full p-0" variant={getDeviceStateBadge(device.state).variant} />
                                                <span>{getDeviceStateBadge(device.state).label}</span>
                                                <span className="text-xs text-muted-foreground">
                                                    {isWirelessDevice(device) ? '(Wi-Fi)' : '(USB)'}
                                                </span>
                                                {reconnectingSerials.includes(device.serial) && (
                                                    <span className="text-xs text-amber-600">(reconnecting...)</span>
                                                )}
                                                {(device.transportId ?? -1) < 0 && (
                                                    <span className="text-xs text-muted-foreground">(stored only)</span>
                                                )}
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    ) : (
                        <Empty>
                            <EmptyHeader>
                                <EmptyMedia variant="icon">
                                    <Smartphone className="h-6 w-6 text-muted-foreground" />
                                </EmptyMedia>
                                <EmptyTitle>No Devices Found</EmptyTitle>
                                <EmptyDescription>Please ensure usage of ADB or refresh the page</EmptyDescription>
                            </EmptyHeader>
                            <EmptyContent>
                                <div className="flex flex-wrap justify-center gap-2">
                                    <Button className="bg-emerald-600 text-white hover:bg-emerald-700" onClick={() => navigate('/redroid')}>
                                        <Server className="h-4 w-4 mr-2" />
                                        Quản lý Redroid
                                    </Button>
                                    <Button onClick={() => window.location.reload()}>Refresh</Button>
                                    <Button variant="outline" onClick={() => setDialogOpen(true)}>Add Device</Button>
                                </div>
                            </EmptyContent>
                        </Empty>
                    )}
                </CardContent>
            </Card>
        </div>
    );
}

// 主 App 组件
function App() {
    return (
        <Router>
            <Routes>
                <Route path="/" element={<DeviceList />} />
                <Route path="/device/:serial" element={<LazyRoute><DeviceDetail /></LazyRoute>} />
                <Route path="/devices" element={<LazyRoute><MultiDeviceView /></LazyRoute>} />
                <Route path="/automation" element={<LazyRoute><Epic7AutoPage /></LazyRoute>} />
                <Route path="/redroid" element={<LazyRoute><RedroidManager /></LazyRoute>} />
            </Routes>
        </Router>
    )
}

export default App
