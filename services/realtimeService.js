import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import { resolveEventIdByIdentifier } from "../utils/eventResolver.js";
import { cacheDel } from "../config/redisClient.js";

/**
 * Socket.IO realtime layer.
 *
 * Two kinds of client:
 *  - signed in (token in the handshake): joined to a private `user:<id>` room for
 *    notifications, exactly as before;
 *  - anyone else (players on the public site, umpires on their phones): may only
 *    join the public rooms below. They carry NO data: a ping says "something in
 *    this event changed, ask again", and the client then reads it through the
 *    normal API, which applies its own access rules. So a ping can never leak
 *    a draft score or anything else private.
 *
 * Public rooms
 *   event:<numeric id>   scores, draws, heats, umpire work and edits of one event
 *   events               an event was created, edited or deleted (the lists)
 */

let io = null;

const MAX_EVENT_ROOMS = 8; // per connection
const LIST_ROOM = "events";
const REG_ROOM = "registrations";
const roomOf = (eventId) => `event:${eventId}`;

// identifier ("evt_..." or a number) -> numeric id, so a join is one lookup at most per minute
const idCache = new Map();
const ID_TTL_MS = 60_000;
const numericEventId = async (identifier) => {
    const key = String(identifier ?? "").trim();
    if (!key || key.length > 64) return null;
    const hit = idCache.get(key);
    if (hit && hit.until > Date.now()) return hit.id;
    const id = await resolveEventIdByIdentifier(key).catch(() => null);
    if (id === null || id === undefined) return null;
    if (idCache.size > 2000) idCache.clear();
    idCache.set(key, { id: String(id), until: Date.now() + ID_TTL_MS });
    return String(id);
};

export function initRealtime(httpServer) {
    io = new Server(httpServer, {
        cors: { origin: "*" }, // matches the API's existing open CORS policy
        path: "/socket.io",
        maxHttpBufferSize: 10_000, // pings and joins are tiny; nothing else is accepted
    });

    io.use((socket, next) => {
        try {
            const token = socket.handshake.auth?.token;
            if (!token) return next(); // anonymous: public rooms only
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            socket.userId = decoded.id;
            next();
        } catch {
            next(new Error("unauthorized"));
        }
    });

    io.on("connection", (socket) => {
        if (socket.userId) socket.join(`user:${socket.userId}`);
        const joined = new Set();

        // join_event("evt_abc" | 900, ack) -> ack({ ok, eventId })
        socket.on("join_event", async (identifier, ack) => {
            const reply = typeof ack === "function" ? ack : () => {};
            try {
                const id = await numericEventId(identifier);
                if (!id) return reply({ ok: false });
                if (!joined.has(id) && joined.size >= MAX_EVENT_ROOMS) return reply({ ok: false, reason: "limit" });
                joined.add(id);
                await socket.join(roomOf(id));
                reply({ ok: true, eventId: id });
            } catch {
                reply({ ok: false });
            }
        });

        socket.on("leave_event", async (identifier) => {
            const id = await numericEventId(identifier);
            if (id && joined.delete(id)) socket.leave(roomOf(id));
        });

        socket.on("join_events", () => socket.join(LIST_ROOM));
        socket.on("leave_events", () => socket.leave(LIST_ROOM));

        // The admin Transactions / All Registrations pages span every event.
        socket.on("join_registrations", () => socket.join(REG_ROOM));
        socket.on("leave_registrations", () => socket.leave(REG_ROOM));
    });

    console.log("🔌 Realtime: Socket.IO initialized");
    return io;
}

/** Emit a notification ping to one user (no-op if realtime not initialized). */
export function emitNotification(userId, payload = {}) {
    if (!io) return;
    io.to(`user:${userId}`).emit("new_notification", { user_id: userId, ...payload });
}

// ─── Public pings ────────────────────────────────────────────────────────────
// Leading edge goes out at once, and anything that arrives inside the window is
// sent once more when it ends, so a burst (a whole round saved, an umpire typing)
// costs two pings and the last word is never lost.
const WINDOWS = { default: 250, draft: 3000, seats: 1500 };
const throttles = new Map();

const throttled = (key, windowMs, send) => {
    let state = throttles.get(key);
    if (!state) {
        state = { pending: false, timer: null };
        throttles.set(key, state);
        send();
        state.timer = setTimeout(function end() {
            if (state.pending) {
                state.pending = false;
                send();
                state.timer = setTimeout(end, windowMs);
            } else {
                throttles.delete(key);
            }
        }, windowMs);
        state.timer.unref?.();
        return;
    }
    state.pending = true;
};

/**
 * Something in this event changed.
 * scope "play": scores, draws, heats, umpire work · "event": its details or categories ·
 * "draft": an umpire's unsubmitted entry (rarely worth more than a mark, so sent slowly).
 */
export function emitEventChange(eventId, scope = "play") {
    if (!io || eventId === null || eventId === undefined) return;
    const id = String(eventId);
    throttled(`${id}|${scope}`, scope === "draft" ? WINDOWS.draft : WINDOWS.default, () =>
        io.to(roomOf(id)).emit("event_changed", { eventId: id, scope, at: Date.now() })
    );
}

/**
 * Seat counts changed (someone registered, cancelled, was approved or replaced).
 * With an event id only that event's room hears it; without one (a payment
 * confirmation does not always say which event) every open event room does, and
 * only the pages that show seat counts act on it. Sent at most about once a
 * second so a rush of registrations does not become a rush of refreshes.
 */
export function emitSeatsChange(eventId = null) {
    if (!io) return;
    // The event page (counts, openings) is kept for a minute. Clear it before
    // pinging, so the refetch the ping causes reads the new numbers, not the old.
    cacheDel("event:detail:*").catch(() => {}).finally(() => announceSeatsChange(eventId));
}

function announceSeatsChange(eventId) {
    // Pages that list registrations across all events hear every registration change.
    throttled("all|registrations", WINDOWS.seats, () =>
        io.to(REG_ROOM).emit("registrations_changed", { eventId: eventId === null || eventId === undefined ? null : String(eventId), at: Date.now() })
    );
    if (eventId !== null && eventId !== undefined) {
        const id = String(eventId);
        throttled(`${id}|seats`, WINDOWS.seats, () => io.to(roomOf(id)).emit("event_changed", { eventId: id, scope: "seats", at: Date.now() }));
        return;
    }
    throttled("all|seats", WINDOWS.seats, () => {
        for (const room of io.sockets.adapter.rooms.keys()) {
            if (room.startsWith("event:")) io.to(room).emit("event_changed", { eventId: room.slice(6), scope: "seats", at: Date.now() });
        }
    });
}

/**
 * This player's own entries changed (replaced, cancelled, verified, added...).
 * Goes only to that user's private room, so only signed-in sockets hear it, and it
 * carries no data: the page asks the dashboard again.
 */
export function emitUserEntriesChange(userId) {
    if (!io || userId === null || userId === undefined || userId === "") return;
    const id = String(userId);
    throttled(`user|${id}|entries`, WINDOWS.default, () =>
        io.to(`user:${id}`).emit("my_entries_changed", { at: Date.now() })
    );
}

/**
 * Ids of the signed-in players who have a socket open right now, so a score
 * change only looks up the people who could actually see it.
 */
export function connectedUserIds() {
    const ids = new Set();
    if (!io) return ids;
    for (const room of io.sockets.adapter.rooms.keys()) if (room.startsWith("user:")) ids.add(room.slice(5));
    return ids;
}

/**
 * A match this player is in (or the draw it belongs to) changed. Goes only to
 * that user's private room and carries no data: the My Matches page asks again.
 */
export function emitMyMatchesChange(userId, eventId = null) {
    if (!io || userId === null || userId === undefined || userId === "") return;
    const id = String(userId);
    throttled(`user|${id}|matches`, WINDOWS.default, () =>
        io.to(`user:${id}`).emit("my_matches_changed", { eventId: eventId === null ? null : String(eventId), at: Date.now() })
    );
}

/**
 * This admin's subscription changed (given, cancelled or bought). Goes only to
 * that admin's private room and carries no data: the page asks for the plan again.
 */
export function emitSubscriptionChange(adminId) {
    if (!io || !adminId) return;
    throttled(`user|${adminId}|subscription`, WINDOWS.default, () =>
        io.to(`user:${adminId}`).emit("my_subscription_changed", { at: Date.now() })
    );
}

/** The list of events changed: one was created, edited or deleted. */
export function emitEventsListChange(action, eventId = null) {
    if (!io) return;
    throttled(`list|${action}|${eventId}`, WINDOWS.default, () =>
        io.to(LIST_ROOM).emit("events_changed", { action, eventId: eventId === null ? null : String(eventId), at: Date.now() })
    );
}

/** For tests: how many sockets are in a room. */
export const roomSize = (name) => io?.sockets.adapter.rooms.get(name)?.size ?? 0;
