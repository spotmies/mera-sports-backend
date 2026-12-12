import { redis, isRedisReady } from "../config/redisClient.js";

// "At most `max` of these per `windowSeconds`", counted in Redis when it is up
// and in this process otherwise.
const memory = new Map();

const memoryHit = (key, windowSeconds) => {
    const now = Date.now();
    if (memory.size > 5000) for (const [k, v] of memory) if (v.until <= now) memory.delete(k);
    const entry = memory.get(key);
    if (!entry || entry.until <= now) {
        memory.set(key, { count: 1, until: now + windowSeconds * 1000 });
        return 1;
    }
    return ++entry.count;
};

/** Counts one attempt. False once `max` has been passed inside the window. */
export const takeAttempt = async (key, max, windowSeconds) => {
    const name = `limit:${key}`;
    if (isRedisReady()) {
        try {
            const count = await redis.incr(name);
            if (count === 1) await redis.expire(name, windowSeconds);
            return count <= max;
        } catch (err) {
            console.warn(`Attempt limit: Redis failed, counting in memory (${err.message})`);
        }
    }
    return memoryHit(name, windowSeconds) <= max;
};

export const clearAttempts = async (key) => {
    const name = `limit:${key}`;
    memory.delete(name);
    if (isRedisReady()) {
        try { await redis.del(name); } catch { /* expires by itself */ }
    }
};

/** Seconds until this counter resets (0 when it is not running), to tell people how long to wait. */
export const attemptWait = async (key) => {
    const name = `limit:${key}`;
    if (isRedisReady()) {
        try {
            const ttl = await redis.ttl(name);
            if (ttl > 0) return ttl;
        } catch { /* fall back to this process's count */ }
    }
    const entry = memory.get(name);
    return entry ? Math.max(0, Math.ceil((entry.until - Date.now()) / 1000)) : 0;
};

/** "about 6 minutes" / "less than a minute", for a message. */
export const waitText = (seconds) => {
    const minutes = Math.ceil(Math.max(0, seconds) / 60);
    return minutes <= 1 ? "a minute" : `${minutes} minutes`;
};
