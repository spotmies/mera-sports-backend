/**
 * Heat times, read exactly as the admin's Heats screen reads them
 * (sports-admin-hub modules/heat/services/timeService.ts).
 */
export const parseTime = (time) => {
    const raw = String(time ?? "").trim().replace(/,/g, ".");
    if (!raw) return null;
    let hh = 0, mm = 0, ss = 0, cs = 0;
    let main = raw;
    if (raw.includes(".")) {
        const parts = raw.split(".");
        if (parts.length !== 2) return null;
        main = parts[0].trim();
        const fraction = parts[1].trim();
        if (!main || !/^\d+$/.test(fraction)) return null;
        cs = Number(fraction.padEnd(2, "0").slice(0, 2));
    }
    if (main.includes(":")) {
        const segments = main.split(":").map((s) => s.trim());
        if (segments.length > 4 || !segments.every((s) => /^\d+$/.test(s))) return null;
        const nums = segments.map(Number);
        if (nums.length === 1) [ss] = nums;
        else if (nums.length === 2) [mm, ss] = nums;
        else if (nums.length === 3) [hh, mm, ss] = nums;
        else {
            if (raw.includes(".")) return null;
            [hh, mm, ss, cs] = nums;
        }
    } else {
        const d = main.replace(/\D/g, "");
        if (!d || d.length > 8) return null;
        if (d.length <= 2) ss = Number(d);
        else if (d.length <= 4) { mm = Number(d.slice(0, -2)); ss = Number(d.slice(-2)); }
        else if (d.length <= 6) { hh = Number(d.slice(0, -4)); mm = Number(d.slice(-4, -2)); ss = Number(d.slice(-2)); }
        else { hh = Number(d.slice(0, -6)); mm = Number(d.slice(-6, -4)); ss = Number(d.slice(-4, -2)); cs = Number(d.slice(-2)); }
    }
    if (mm >= 60 || ss >= 60 || cs > 99) return null;
    return { hh, mm, ss, cs };
};

const pad = (n) => String(n).padStart(2, "0");

/** "HH:MM:SS:CC", or "" when it is not a time. */
export const normalizeTime = (time) => {
    const t = parseTime(time);
    return t ? `${pad(t.hh)}:${pad(t.mm)}:${pad(t.ss)}:${pad(t.cs)}` : "";
};

export const timeToCs = (time) => {
    const t = parseTime(time);
    return t ? t.hh * 360000 + t.mm * 6000 + t.ss * 100 + t.cs : null;
};
