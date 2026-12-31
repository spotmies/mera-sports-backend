import { supabaseAdmin } from "../config/supabaseClient.js";
import { emitEventChange, emitEventsListChange, emitSeatsChange } from "../services/realtimeService.js";
import { pingPlayersOfEvent } from "../services/playerMatchesLive.js";
import { resolveEventIdByIdentifier } from "../utils/eventResolver.js";
import { WRITE_METHODS, clearReadCache } from "./responseCache.js";

/**
 * Tells connected clients when something worth refreshing was written.
 *
 * Mounted once, next to invalidateReadCacheOnWrite, so every successful write to
 * the routes below is covered without touching each controller. The ping goes
 * out only after the read cache is cleared, so the client that asks again gets
 * the new data. It carries ids and a scope, never data (see realtimeService).
 */

const UUID = "[0-9a-fA-F-]{36}";
const SEG = "([^/]+)";

/** [pattern, scope, how to find the event]; first match wins. */
const RULES = [
    // scores typed or finalised by the admin
    [new RegExp(`^/admin/matches/(?:generate|generate-league|category)/${SEG}`), "play", "param"],
    [new RegExp(`^/admin/matches/${SEG}/(?:finalize|reset-results)$`), "play", "param"],
    [new RegExp(`^/admin/matches/(${UUID})(?:/(?:score|outcome))?$`), "play", "match"],
    [/^\/admin\/matches(?:\/bulk|\/reorder|\/round-sets\/update)?$/, "play", "body"],
    // draws, groups and heats
    [new RegExp(`^/admin/events/${SEG}/(?:categories|league|heat-assignments|brackets|matches|draws)(?:/|$)`), "play", "param"],
    [/^\/admin\/brackets$/, "play", "body"],
    [new RegExp(`^/admin/brackets/${SEG}$`), "play", "bracket"],
    // umpires
    [new RegExp(`^/admin/events/${SEG}/umpires(?:/|$)`), "umpires", "param"],
    [new RegExp(`^/umpire/matches/(${UUID})/draft$`), "draft", "match"],
    [new RegExp(`^/umpire/matches/(${UUID})/(?:submit|outcome|correct)$`), "play", "match"],
    [new RegExp(`^/umpire/events/${SEG}/heats/[^/]+/[^/]+/draft$`), "draft", "param"],
    [new RegExp(`^/umpire/events/${SEG}/heats/`), "play", "param"],
    [new RegExp(`^/admin/umpire-assignments/(${UUID})$`), "play", "match"],
    [/^\/admin\/umpire-assignments$/, "play", "body"],
    [new RegExp(`^/admin/match-corrections/(${UUID})$`), "play", "match"],
    // registrations: seat counts. The event is read from the body when it is
    // there; otherwise every open event page is told (only seat pages act on it).
    [/^\/payment\/(?:verify-razorpay-payment|submit-manual-payment|register-free)$/, "seats", "seatsBody"],
    [/^\/cart\/verify$/, "seats", "seatsBody"],
    [/^\/institute\/entries\/(?:qr|verify|cancel)$/, "seats", "seatsBody"],
    [new RegExp(`^/institute/entries/cancel/${SEG}/withdraw$`), "seats", "seatsBody"],
    [new RegExp(`^/player/entries/${SEG}/(?:replace|cancel)$`), "seats", "seatsBody"],
    [new RegExp(`^/admin/(?:transactions|registrations|registration-requests|entry-refunds)/${SEG}/(?:verify|reject|replace-player|cancel|approve)$`), "seats", "seatsBody"],
    [/^\/admin\/add-entries$/, "seats", "seatsBody"],
    [/^\/admin\/transactions\/bulk-update$/, "seats", "seatsBody"],
];

const eventsRoutes = [
    // [method, pattern, action]
    ["POST", /^\/events\/create$/, "created"],
    ["PUT", new RegExp(`^/events/${SEG}$`), "updated"],
    ["DELETE", new RegExp(`^/events/${SEG}$`), "deleted"],
    ["PATCH", new RegExp(`^/events/${SEG}/categories/[^/]+/registration$`), "updated"],
    // Master events change the cards on the events list. No capture group:
    // a master id is not an event id.
    ["POST", /^\/admin\/master-events$/, "updated"],
    ["PUT", /^\/admin\/master-events\/[^/]+$/, "updated"],
    ["DELETE", /^\/admin\/master-events\/[^/]+$/, "updated"],
];

const firstNumber = (...values) => values.find((v) => v !== undefined && v !== null && v !== "");

const lookup = async (table, id) => {
    const { data } = await supabaseAdmin.from(table).select("event_id").eq("id", id).maybeSingle();
    return data?.event_id ?? null;
};

const resolveEvent = async (how, ref, body) => {
    if (how === "param") return resolveEventIdByIdentifier(ref);
    if (how === "match") return lookup("matches", ref);
    if (how === "bracket") return lookup("event_brackets", ref);
    if (how === "seatsBody") {
        const given = firstNumber(body?.eventId, body?.event_id);
        return given === undefined ? null : resolveEventIdByIdentifier(given).catch(() => null);
    }
    const raw = firstNumber(body?.eventId, body?.event_id, body?.matches?.[0]?.event_id, body?.matches?.[0]?.eventId);
    return raw === undefined ? null : resolveEventIdByIdentifier(raw);
};

export const realtimeOnWrite = (req, res, next) => {
    if (!WRITE_METHODS.has(req.method)) return next();
    const path = req.originalUrl.split("?")[0].replace(/^\/api/, "");

    const rule = RULES.find(([pattern]) => pattern.test(path));
    const list = eventsRoutes.find(([method, pattern]) => method === req.method && pattern.test(path));
    if (!rule && !list) return next();

    // A deleted row cannot be looked up afterwards, so for deletes the event is found first.
    const early = req.method === "DELETE" && rule && (rule[2] === "match" || rule[2] === "bracket");
    const find = () => {
        if (!rule) return Promise.resolve(null);
        const [pattern, , how] = rule;
        return resolveEvent(how, pattern.exec(path)?.[1], req.body);
    };
    const found = early ? find().catch(() => null) : null;
    const begin = () => {
        res.on("finish", async () => {
            if (res.statusCode >= 400) return;
            try {
                await clearReadCache();
                if (rule) {
                    const eventId = await (found ?? find());
                    if (rule[1] === "seats") emitSeatsChange(eventId);
                    else if (eventId !== null && eventId !== undefined) {
                        emitEventChange(eventId, rule[1]);
                        // The players in this event, on their My Matches page.
                        if (rule[1] === "play" || rule[1] === "draft") void pingPlayersOfEvent(eventId);
                    }
                }
                if (list) {
                    const [, pattern, action] = list;
                    const ref = pattern.exec(path)?.[1];
                    const eventId = ref ? await resolveEventIdByIdentifier(ref).catch(() => null) : null;
                    emitEventsListChange(action, eventId);
                    if (eventId !== null && eventId !== undefined) emitEventChange(eventId, "event");
                }
            } catch (err) {
                console.error("Realtime ping failed:", err?.message || err);
            }
        });
        next();
    };
    if (found) found.then(begin, begin); else begin();
};
