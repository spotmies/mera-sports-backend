import { normalizeWhatsAppNumber } from "./whatsapp.js";

// Registration stores mobile as a bare 10-digit string.
export const bareMobileOf = (value) => {
    const normalized = normalizeWhatsAppNumber(value);
    return normalized ? normalized.slice(2) : String(value || "").trim();
};

// Writes that change who is on one number run one after another (per server
// process): family joins at signup, and adding a family member. PostgREST gives
// no transaction across these writes, so this is what stops two simultaneous
// requests on a number from interleaving - a double tap on "Add" would
// otherwise pass the same-player check twice and create the player twice.
const mobileJoinQueue = new Map();
export const withMobileLock = async (mobile, fn) => {
    const key = bareMobileOf(mobile);
    const previous = mobileJoinQueue.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    mobileJoinQueue.set(key, run);
    try {
        return await run;
    } finally {
        if (mobileJoinQueue.get(key) === run) mobileJoinQueue.delete(key);
    }
};
