/**
 * Safe localStorage preference helpers so UI settings survive page reloads and restarts.
 */

export function readPref<T>(key: string, fallback: T): T {
    try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return fallback;
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

export function writePref<T>(key: string, value: T): void {
    try {
        window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // Ignore storage quota / private-mode errors
    }
}

export function removePref(key: string): void {
    try {
        window.localStorage.removeItem(key);
    } catch {
        // Ignore
    }
}
