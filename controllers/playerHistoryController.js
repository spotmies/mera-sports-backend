// GET /api/player/my-history
// The signed-in player's history across all their events, year by year.
// Same visibility rule as My Matches (only published draws). See utils/playerHistory.js.
import { cacheGet, cacheSet } from "../config/redisClient.js";
import { loadPlayerEntries } from "./playerMatchesController.js";
import { buildHistory } from "../utils/playerHistory.js";

const MAX_EVENTS = 80;
const BATCH = 8;
// History changes only when a match is saved: two minutes is fresh enough and spares the database.
const TTL_SECONDS = 120;

export const getMyHistory = async (req, res) => {
    try {
        const cacheKey = `player-history:${req.user.id}`;
        const cached = await cacheGet(cacheKey);
        res.set("Cache-Control", "no-store");
        if (cached) return res.json(cached);

        const loaded = await loadPlayerEntries(req.user.id, MAX_EVENTS, { batch: BATCH });
        if (!loaded) return res.status(404).json({ success: false, message: "Player not found" });

        const payload = { success: true, generatedAt: new Date().toISOString(), ...buildHistory(loaded.events) };
        void cacheSet(cacheKey, payload, TTL_SECONDS);
        return res.json(payload);
    } catch (err) {
        console.error("[my-history] failed:", err?.message || err);
        return res.status(500).json({ success: false, message: "Could not load your history" });
    }
};
