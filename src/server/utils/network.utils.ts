const normalizeIp = (value: string): string => {
    if (value.startsWith("::ffff:")) {
        return value.substring(7);
    }

    return value;
};

const isPrivateIpv4 = (ip: string): boolean => {
    const parts = ip.split(".");
    if (parts.length !== 4) {
        return false;
    }
    const nums = parts.map((p) => Number.parseInt(p, 10));
    if (nums.some((n, i) => !Number.isInteger(n) || n < 0 || n > 255 || String(n) !== parts[i])) {
        return false;
    }
    const [a, b] = nums;
    // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 (Tailscale/CGNAT), 127.0.0.0/8
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
};

export const isHomeNetwork = (ip: string): boolean => {
    const normalizedIp = normalizeIp(ip.trim().toLowerCase());

    if (normalizedIp === "::1" || normalizedIp === "localhost" || normalizedIp.startsWith("fc") || normalizedIp.startsWith("fd") || normalizedIp.startsWith("fe80:")) {
        return true;
    }

    return isPrivateIpv4(normalizedIp);
};

export const isHomeHostname = (hostname: string): boolean => {
    const normalizedHost = normalizeIp(hostname.trim().toLowerCase());

    if (!normalizedHost) {
        return false;
    }

    if (normalizedHost === "localhost" || normalizedHost.endsWith(".local") || normalizedHost.endsWith(".lan")) {
        return true;
    }

    return isPrivateIpv4(normalizedHost);
};
