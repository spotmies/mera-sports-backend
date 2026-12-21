/**
 * Umpire scoring for heats.
 *
 * The heats of one round are a single document (leagues.rules.heats), written
 * whole by the admin's Heats screen. heat_umpires says who times which heat and
 * holds the typed times; Submit writes only that heat into the document, and
 * only if nobody else wrote the document in between. The submitted heat is
 * stamped, so an admin screen opened before it cannot put the old one back
 * (see keepUmpireHeats, used by saveLeagueConfig).
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { resolveEventIdByIdentifier } from "../utils/eventResolver.js";
import { normalizeTime, timeToCs } from "../utils/heatTime.js";
import { umpireCategoryLabel, flagOwn, memberNames, playsIn } from "../utils/umpireScoring.js";
import { adminNameOf, heatResultOf, logHeatChange } from "../utils/heatScoreLog.js";

const MARKS = ["DNS", "DNF", "DSQ"];
const MAX_COURT = 40;
const MAX_TIME_TEXT = 14;

const now = () => new Date().toISOString();
const refuse = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });
const handle = (label, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        console.error(`UMPIRE HEAT ${label} ERROR:`, err?.message || err);
        if (!res.headersSent) refuse(res, 500, "Something went wrong. Please try again.");
    }
};
const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};
const missingTable = (error) => ["42P01", "PGRST205"].includes(error?.code);

const loadRound = (eventId, categoryKey) =>
    read(supabaseAdmin.from("leagues").select("id, category_id, category_label, participants, rules, updated_at")
        .eq("event_id", eventId).eq("category_id", categoryKey).maybeSingle());

const heatsOf = (league) => (league?.rules?.format === "HEAT" && Array.isArray(league.rules.heats) ? league.rules.heats : []);
const splitKey = (key) => {
    const m = /^(.*)_HR(\d+)$/i.exec(String(key));
    return m ? { base: m[1], round: Number(m[2]) } : { base: String(key), round: 1 };
};
const markOf = (lane) => lane.outcome || (lane.dnf ? "DNF" : "");

/** One assigned heat as the umpire's screens show it, or null when it no longer exists. */
const heatView = (assignment, league, event) => {
    const heat = heatsOf(league).find((h) => String(h.id) === String(assignment.heat_id));
    if (!heat) return null;
    const { base, round } = splitKey(assignment.category_key);
    const cat = (Array.isArray(event?.categories) ? event.categories : []).find((c) => String(c?.id) === base) || null;
    const players = new Map((league.participants || []).map((p) => [String(p.id), p]));
    const done = heat.status === "COMPLETED" || league.rules.timesLocked === true;
    const lanes = [...(heat.lanes || [])].sort((a, b) => a.laneNumber - b.laneNumber).map((lane) => {
        const p = players.get(String(lane.playerId));
        return {
            playerId: String(lane.playerId),
            lane: lane.laneNumber,
            name: p?.name || "Player",
            members: memberNames(p),
            time: lane.time || "",
            outcome: markOf(lane),
            // Finishing place as the organiser's screen has it (ties and tie-breaks included).
            position: done && !markOf(lane) && Number(lane.position) > 0 ? Number(lane.position) : null,
        };
    });
    // A draft typed for a different line-up no longer applies.
    const draftFits = assignment.draft?.lanes?.length === lanes.length
        && assignment.draft.lanes.every((d) => lanes.some((l) => l.playerId === String(d.playerId)));
    return {
        eventId: event?.id ?? assignment.event_id,
        categoryKey: assignment.category_key,
        heatId: String(heat.id),
        category: umpireCategoryLabel(event, cat, league.category_label || base),
        name: heat.name || `Heat ${heat.heatNumber}`,
        heatNumber: Number(heat.heatNumber) || 0,
        round,
        court: assignment.court || null,
        lanes,
        status: done ? "done" : draftFits ? "in_progress" : "ready",
        draft: !done && draftFits ? assignment.draft : null,
        submittedAt: assignment.submitted_at || null,
        // The organiser changed it after the umpire submitted: their times are the ones that count.
        correctedByAdmin: Boolean(heat.adminEditedAt),
        // The umpire may take back a heat they submitted, until the organiser locks or builds on it.
        canReopen: done && !league.rules.timesLocked && Boolean(heat.umpireSubmittedAt) && !heat.adminEditedAt && Boolean(assignment.submitted_at),
        updatedAt: assignment.updated_at,
    };
};

/** The umpire's heats, on one event or on all. With their mobile, heats they race in are marked. */
export const heatsForUmpire = async (umpireId, eventId = null, mobile = null) => {
    let query = supabaseAdmin.from("heat_umpires").select("*").eq("umpire_id", umpireId);
    if (eventId != null) query = query.eq("event_id", eventId);
    const { data: rows, error } = await query;
    if (error) {
        if (missingTable(error)) return [];
        throw error;
    }
    if (!rows?.length) return [];
    const eventIds = [...new Set(rows.map((r) => r.event_id))];
    const [events, leagues] = await Promise.all([
        read(supabaseAdmin.from("events").select("id, sports, categories").in("id", eventIds)),
        read(supabaseAdmin.from("leagues").select("event_id, category_id, category_label, participants, rules").in("event_id", eventIds)),
    ]);
    const items = rows
        .map((r) => {
            const league = (leagues || []).find((l) => String(l.event_id) === String(r.event_id) && String(l.category_id) === r.category_key);
            const view = heatView(r, league, (events || []).find((e) => String(e.id) === String(r.event_id)));
            if (!view) return null;
            const inHeat = new Set(view.lanes.map((l) => l.playerId));
            return { view, entrants: (league.participants || []).filter((p) => inHeat.has(String(p.id))) };
        })
        .filter(Boolean);
    if (mobile) await flagOwn(items, mobile);
    return items.map((i) => i.view)
        .sort((a, b) => Number(a.status === "done") - Number(b.status === "done")
            || a.category.localeCompare(b.category) || a.round - b.round || a.heatNumber - b.heatNumber);
};

/** Takes the umpire off heats they have not submitted (removed from the event, or turned off). */
export const unassignHeats = async ({ umpireId, eventId = null }) => {
    let query = supabaseAdmin.from("heat_umpires").delete().eq("umpire_id", umpireId).is("submitted_at", null);
    if (eventId != null) query = query.eq("event_id", eventId);
    const { data, error } = await query.select("heat_id");
    if (error) {
        if (missingTable(error)) return 0; // before the migration
        throw error;
    }
    return (data || []).length;
};

/**
 * The admin cleared this round's times: typed and submitted umpire times go too,
 * and an umpire's open screen is out of date. The umpire and court stay.
 */
export const clearHeatDrafts = async (eventId, categoryKey) => {
    const { error } = await supabaseAdmin.from("heat_umpires")
        .update({ draft: null, submitted_at: null, updated_at: now() })
        .eq("event_id", eventId).eq("category_key", categoryKey);
    if (error && !missingTable(error)) console.error("UMPIRE CLEAR HEAT DRAFTS ERROR:", error.message || error);
};

/**
 * The admin saved the round with new heat ids (heats redistributed): the umpire given
 * Heat 2 keeps Heat 2. Each assignment whose heat is gone moves to the new heat with the
 * same number, unless that one already has an umpire. The line-up may have changed, so
 * what was typed is dropped. Without this the heats vanished from the umpire's screen.
 */
export const carryHeatUmpires = async (eventId, categoryKey, oldHeats, newHeats) => {
    if (!Array.isArray(oldHeats) || !Array.isArray(newHeats)) return;
    const newIds = new Set(newHeats.map((h) => String(h?.id)));
    if (oldHeats.every((h) => newIds.has(String(h?.id)))) return;
    const { data: rows, error } = await supabaseAdmin.from("heat_umpires").select("heat_id")
        .eq("event_id", eventId).eq("category_key", categoryKey);
    if (error) {
        if (!missingTable(error)) console.error("UMPIRE CARRY HEATS ERROR:", error.message || error);
        return;
    }
    const taken = new Set((rows || []).map((r) => String(r.heat_id)));
    for (const row of rows || []) {
        if (newIds.has(String(row.heat_id))) continue;
        const old = oldHeats.find((h) => String(h?.id) === String(row.heat_id));
        const target = old && newHeats.find((h) => Number(h?.heatNumber) === Number(old.heatNumber) && !taken.has(String(h.id)));
        if (!target) continue;
        const { error: moveError } = await supabaseAdmin.from("heat_umpires")
            .update({ heat_id: String(target.id), draft: null, submitted_at: null, updated_at: now() })
            .eq("event_id", eventId).eq("category_key", categoryKey).eq("heat_id", row.heat_id);
        if (moveError) console.error("UMPIRE CARRY HEATS ERROR:", moveError.message || moveError);
        else { taken.add(String(target.id)); taken.delete(String(row.heat_id)); }
    }
};

/**
 * For the admin's save of a round: a heat an umpire submitted stays as stored
 * when the screen saving it has not seen that submission.
 */
export const keepUmpireHeats = (stored, incoming) => {
    if (!Array.isArray(stored) || !Array.isArray(incoming)) return incoming;
    const lineUp = (heat) => (heat?.lanes || []).map((l) => String(l.playerId)).sort().join("|");
    return incoming.map((heat) => {
        const old = stored.find((h) => String(h.id) === String(heat?.id));
        return old?.umpireSubmittedAt && heat.umpireSubmittedAt !== old.umpireSubmittedAt && lineUp(old) === lineUp(heat) ? old : heat;
    });
};

/** Changes one heat of a round, retrying when someone else saved in between. */
const writeHeat = async (eventId, categoryKey, heatId, change) => {
    for (let attempt = 0; attempt < 4; attempt++) {
        const league = await loadRound(eventId, categoryKey);
        const heat = heatsOf(league).find((h) => String(h.id) === heatId);
        if (!heat) return { error: "This heat no longer exists. Ask the organiser." };
        const next = change(heat, league);
        if (next.error) return next;
        const heats = heatsOf(league).map((h) => (String(h.id) === heatId ? next.heat : h));
        const rows = await read(
            supabaseAdmin.from("leagues").update({ rules: { ...league.rules, heats }, updated_at: now() })
                .eq("id", league.id).eq("updated_at", league.updated_at).select("id")
        );
        if (rows?.length) return { league: { ...league, rules: { ...league.rules, heats } } };
    }
    return { error: "The heats are being changed right now. Try again in a moment." };
};

// ─── Admin ───────────────────────────────────────────────────────────────────

const eventIdOf = async (req, res) => {
    const id = await resolveEventIdByIdentifier(req.params.id);
    if (id == null) refuse(res, 404, "Event not found.");
    return id;
};

// GET /api/admin/events/:id/heat-assignments?categoryKey=
export const listHeatAssignments = handle("LIST", async (req, res) => {
    const eventId = await eventIdOf(req, res);
    if (eventId == null) return;
    const categoryKey = String(req.query.categoryKey || "");
    const rows = await read(supabaseAdmin.from("heat_umpires").select("*").eq("event_id", eventId).eq("category_key", categoryKey));
    const ids = [...new Set((rows || []).map((r) => r.umpire_id))];
    const umpires = ids.length ? await read(supabaseAdmin.from("umpires").select("id, name").in("id", ids)) : [];
    res.json({
        success: true,
        assignments: (rows || []).map((r) => ({
            heatId: r.heat_id,
            umpireId: r.umpire_id,
            umpireName: (umpires || []).find((u) => u.id === r.umpire_id)?.name || "",
            court: r.court,
            inProgress: Boolean(r.draft) && !r.submitted_at,
            draft: r.draft,
            submittedAt: r.submitted_at,
        })),
    });
});

// PUT /api/admin/events/:id/heat-assignments  { categoryKey, heatId, umpireId: string | null, court? }
export const assignHeatUmpire = handle("ASSIGN", async (req, res) => {
    const eventId = await eventIdOf(req, res);
    if (eventId == null) return;
    const { categoryKey, heatId, umpireId, court } = req.body || {};
    const key = String(categoryKey || ""), heat = String(heatId || "");
    if (!heatsOf(await loadRound(eventId, key)).some((h) => String(h.id) === heat)) {
        return refuse(res, 404, "Heat not found. Save the heats first.");
    }
    const mine = () => supabaseAdmin.from("heat_umpires");
    const current = await read(mine().select("*").eq("event_id", eventId).eq("category_key", key).eq("heat_id", heat).maybeSingle());

    if (umpireId === null) {
        if (current) {
            await read(mine().delete().eq("event_id", eventId).eq("category_key", key).eq("heat_id", heat).select("heat_id"));
            const old = await read(supabaseAdmin.from("umpires").select("name").eq("id", current.umpire_id).maybeSingle());
            await logHeatChange({ eventId, categoryKey: key, heat: heatsOf(await loadRound(eventId, key)).find((h) => String(h.id) === heat) || heat, action: "unassign", by: await adminNameOf(req.user), before: { umpireName: old?.name || "" } });
        }
        return res.json({ success: true });
    }
    const next = umpireId === undefined ? current?.umpire_id : String(umpireId);
    if (!next) return refuse(res, 400, "Choose an umpire first.");
    if (next !== current?.umpire_id) {
        const umpire = await read(supabaseAdmin.from("umpires").select("id, active").eq("id", next).maybeSingle());
        if (!umpire?.active) return refuse(res, 409, "This umpire cannot be given matches.");
        const onList = await read(supabaseAdmin.from("event_umpires").select("umpire_id").eq("event_id", eventId).eq("umpire_id", next).limit(1));
        if (!onList?.length) return refuse(res, 409, "Add this umpire to the event first (Umpires tab).");
    }
    const row = {
        umpire_id: next,
        court: court === undefined ? current?.court ?? null : String(court || "").trim().slice(0, MAX_COURT) || null,
        updated_at: now(),
        ...(next !== current?.umpire_id ? { draft: null, submitted_at: null } : {}),
    };
    if (current) await read(mine().update(row).eq("event_id", eventId).eq("category_key", key).eq("heat_id", heat).select("heat_id"));
    else await read(mine().insert({ event_id: eventId, category_key: key, heat_id: heat, ...row }).select("heat_id"));
    if (next !== current?.umpire_id) {
        const [who, was] = await Promise.all([
            read(supabaseAdmin.from("umpires").select("name").eq("id", next).maybeSingle()),
            current ? read(supabaseAdmin.from("umpires").select("name").eq("id", current.umpire_id).maybeSingle()) : null,
        ]);
        const round = await loadRound(eventId, key);
        await logHeatChange({ eventId, categoryKey: key, heat: heatsOf(round).find((h) => String(h.id) === heat) || heat, action: "assign", by: await adminNameOf(req.user), before: was ? { umpireName: was.name || "" } : null, after: { umpireName: who?.name || "" } });
    }
    res.json({ success: true });
});

// ─── Umpire ──────────────────────────────────────────────────────────────────

/** This umpire's heat, still on the event's list. */
const myHeat = async (req, res) => {
    const eventId = await resolveEventIdByIdentifier(req.params.eventId);
    const key = String(req.params.categoryKey), heat = String(req.params.heatId);
    const assignment = eventId == null ? null : await read(
        supabaseAdmin.from("heat_umpires").select("*").eq("event_id", eventId).eq("category_key", key).eq("heat_id", heat).maybeSingle()
    );
    if (!assignment || assignment.umpire_id !== req.umpire.id) {
        refuse(res, 404, "This heat is not given to you. Ask the organiser.", "NOT_YOUR_MATCH");
        return null;
    }
    const onList = await read(supabaseAdmin.from("event_umpires").select("umpire_id").eq("event_id", eventId).eq("umpire_id", req.umpire.id).limit(1));
    if (!onList?.length) {
        refuse(res, 403, "You are no longer on this event's umpire list.", "NOT_ON_EVENT");
        return null;
    }
    const [league, event] = await Promise.all([
        loadRound(eventId, key),
        read(supabaseAdmin.from("events").select("id, sports, categories").eq("id", eventId).maybeSingle()),
    ]);
    const view = heatView(assignment, league, event);
    if (!view) {
        refuse(res, 404, "This heat no longer exists. Ask the organiser.");
        return null;
    }
    const inHeat = new Set(view.lanes.map((l) => l.playerId));
    const entrants = (league.participants || []).filter((p) => inHeat.has(String(p.id)));
    const ownMatch = await playsIn(entrants, req.umpire.mobile);
    return { eventId, key, heat, assignment, league, event, view, ownMatch };
};

// POST .../reopen  { updatedAt }  The umpire corrects a mistake in a heat they submitted.
// Their times come back as a draft; the heat shows In Progress until they submit again.
export const umpireHeatReopen = handle("REOPEN", async (req, res) => {
    const ctx = await myHeat(req, res);
    if (!ctx) return;
    if (!ctx.view.canReopen) {
        return refuse(res, 409, ctx.view.correctedByAdmin
            ? "The organiser has changed this heat. Ask them if it needs another change."
            : "This heat can no longer be changed here. Ask the organiser.", "CANNOT_REOPEN");
    }
    if (ctx.ownMatch) return refuse(res, 403, "You are in this heat, so you cannot time it.", "OWN_MATCH");
    if (String(req.body?.updatedAt || "") !== String(ctx.assignment.updated_at)) {
        return refuse(res, 409, "This heat was changed by someone else. Reload it to see the latest.", "STALE");
    }
    // A later round was made from these times: they are no longer the umpire's to change.
    const { base, round } = splitKey(ctx.key);
    const next = await loadRound(ctx.eventId, `${base}_HR${round + 1}`);
    if (next) return refuse(res, 409, "The next round is already made from these times. Ask the organiser.", "CANNOT_REOPEN");

    const draft = { lanes: ctx.view.lanes.map((l) => ({ playerId: l.playerId, time: l.time, outcome: l.outcome })), savedAt: now() };
    const claimed = await claim(ctx, { draft, submitted_at: null });
    if (!claimed) return refuse(res, 409, "This heat was changed by someone else. Reload it to see the latest.", "STALE");
    const written = await writeHeat(ctx.eventId, ctx.key, ctx.heat, (heat) => {
        if (heat.adminEditedAt || !heat.umpireSubmittedAt) return { error: "The organiser has changed this heat." };
        const { umpireSubmittedAt: _s, ...rest } = heat;
        return { heat: { ...rest, status: "IP" } };
    });
    if (written.error) {
        await supabaseAdmin.from("heat_umpires").update({ draft: null, submitted_at: ctx.assignment.submitted_at, updated_at: now() })
            .eq("event_id", ctx.eventId).eq("category_key", ctx.key).eq("heat_id", ctx.heat);
        return refuse(res, 409, written.error, "CANNOT_REOPEN");
    }
    await logHeatChange({
        eventId: ctx.eventId, categoryKey: ctx.key, heat: heatsOf(written.league).find((h) => String(h.id) === ctx.heat) || ctx.heat,
        action: "umpire_reopen", by: { role: "umpire", id: req.umpire.id, name: req.umpire.name },
        before: heatResultOf(ctx.league.rules.heats.find((h) => String(h.id) === ctx.heat), ctx.league.participants), after: null,
    });
    res.json({ success: true, heat: heatView(claimed, written.league, ctx.event) });
});

const writable = (ctx, req, res) => {
    if (ctx.view.status === "done") return refuse(res, 409, "This heat already has its times. Ask the organiser if they need a change.", "ALREADY_DONE"), false;
    if (ctx.ownMatch) return refuse(res, 403, "You are in this heat, so you cannot time it. Ask the organiser to give it to another umpire.", "OWN_MATCH"), false;
    if (String(req.body?.updatedAt || "") !== String(ctx.assignment.updated_at)) {
        return refuse(res, 409, "This heat was changed by someone else. Reload it to see the latest.", "STALE"), false;
    }
    const lanes = Array.isArray(req.body?.lanes) ? req.body.lanes : [];
    const ids = new Set(lanes.map((l) => String(l?.playerId)));
    if (lanes.length !== ctx.view.lanes.length || !ctx.view.lanes.every((l) => ids.has(l.playerId))) {
        return refuse(res, 409, "The line-up of this heat has changed. Reload it.", "STALE"), false;
    }
    return true;
};

const typed = (lanes) => lanes.map((l) => ({
    playerId: String(l.playerId),
    time: String(l.time ?? "").slice(0, MAX_TIME_TEXT),
    outcome: MARKS.includes(l.outcome) ? l.outcome : "",
}));

/** Takes this version of the assignment: only one write can. */
const claim = async (ctx, fields) => {
    const rows = await read(
        supabaseAdmin.from("heat_umpires").update({ ...fields, updated_at: now() })
            .eq("event_id", ctx.eventId).eq("category_key", ctx.key).eq("heat_id", ctx.heat)
            .eq("updated_at", ctx.assignment.updated_at).select("*")
    );
    return rows?.[0] || null;
};

// GET /api/umpire/events/:eventId/heats/:categoryKey/:heatId
export const umpireHeat = handle("VIEW", async (req, res) => {
    const ctx = await myHeat(req, res);
    if (ctx) res.json({ success: true, heat: { ...ctx.view, ownMatch: ctx.ownMatch } });
});

// PUT .../draft  { lanes: [{ playerId, time, outcome }], updatedAt }
export const umpireHeatDraft = handle("DRAFT", async (req, res) => {
    const ctx = await myHeat(req, res);
    if (!ctx || !writable(ctx, req, res)) return;
    const draft = { lanes: typed(req.body.lanes), savedAt: now() };
    const saved = await claim(ctx, { draft });
    if (!saved) return refuse(res, 409, "This heat was changed by someone else. Reload it to see the latest.", "STALE");
    // The first time, the heat shows as In Progress on the admin screen.
    if (!ctx.assignment.draft) {
        await writeHeat(ctx.eventId, ctx.key, ctx.heat, (heat) =>
            heat.status === "SCHEDULED" ? { heat: { ...heat, status: "IP" } } : { error: "unchanged" });
    }
    res.json({ success: true, draft, updatedAt: saved.updated_at });
});

// POST .../submit  { lanes: [{ playerId, time, outcome }], updatedAt }
export const umpireHeatSubmit = handle("SUBMIT", async (req, res) => {
    const ctx = await myHeat(req, res);
    if (!ctx || !writable(ctx, req, res)) return;
    const lanes = typed(req.body.lanes);
    for (const lane of lanes) {
        if (!lane.outcome && !normalizeTime(lane.time)) {
            const name = ctx.view.lanes.find((l) => l.playerId === lane.playerId)?.name;
            return refuse(res, 400, `Give ${name} a valid time, or mark DNS, DNF or DSQ.`, "SCORE_INCOMPLETE");
        }
    }
    const claimed = await claim(ctx, { draft: { lanes, savedAt: now() } });
    if (!claimed) return refuse(res, 409, "This heat was changed by someone else. Reload it to see the latest.", "STALE");

    const stamp = now();
    const written = await writeHeat(ctx.eventId, ctx.key, ctx.heat, (heat) => {
        if (heat.status === "COMPLETED") return { error: "This heat already has its times. Ask the organiser if they need a change." };
        const entered = new Map(lanes.map((l) => [l.playerId, l]));
        if ((heat.lanes || []).length !== entered.size || !heat.lanes.every((l) => entered.has(String(l.playerId)))) {
            return { error: "The line-up of this heat has changed. Reload it." };
        }
        const next = heat.lanes.map((lane) => {
            const { time, outcome } = entered.get(String(lane.playerId));
            const { outcome: _o, time: _t, position: _p, teamMemberTimes, ...rest } = lane;
            return outcome
                ? { ...rest, outcome, dnf: true }
                : { ...rest, time: normalizeTime(time), dnf: false, ...(teamMemberTimes ? { teamMemberTimes } : {}) };
        });
        const order = next.filter((l) => l.time).sort((a, b) => timeToCs(a.time) - timeToCs(b.time)).map((l) => l.playerId);
        return {
            heat: {
                ...heat,
                adminEditedAt: undefined,
                status: "COMPLETED",
                umpireSubmittedAt: stamp,
                lanes: next.map((l) => (order.includes(l.playerId) ? { ...l, position: order.indexOf(l.playerId) + 1 } : l)),
            },
        };
    });
    if (written.error) return refuse(res, 409, written.error, "NOT_SAVED");

    const [row] = await read(
        supabaseAdmin.from("heat_umpires").update({ draft: null, submitted_at: stamp, updated_at: now() })
            .eq("event_id", ctx.eventId).eq("category_key", ctx.key).eq("heat_id", ctx.heat).select("*")
    );
    const submitted = heatsOf(written.league).find((h) => String(h.id) === ctx.heat);
    await logHeatChange({
        eventId: ctx.eventId, categoryKey: ctx.key, heat: submitted || ctx.heat, action: "umpire_submit",
        by: { role: "umpire", id: req.umpire.id, name: req.umpire.name },
        before: null, after: heatResultOf(submitted, ctx.league.participants),
    });
    res.json({ success: true, heat: heatView(row, written.league, ctx.event) });
});

// GET /api/admin/events/:id/heat-score-log?categoryKey=&heatId=   Who did what to a heat, newest first.
export const heatScoreHistory = handle("HISTORY", async (req, res) => {
    const eventId = await eventIdOf(req, res);
    if (eventId == null) return;
    const categoryKey = String(req.query.categoryKey || ""), heatId = String(req.query.heatId || "");
    if (!categoryKey || !heatId) return refuse(res, 400, "Say which heat.");
    const { data, error } = await supabaseAdmin.from("heat_score_log").select("*")
        .eq("event_id", eventId).eq("category_key", categoryKey).eq("heat_id", heatId)
        .order("created_at", { ascending: false }).limit(200);
    if (error) {
        if (missingTable(error)) return res.json({ success: true, log: [], tableMissing: true });
        throw error;
    }
    res.json({
        success: true,
        log: (data || []).map((r) => ({
            id: r.id, action: r.action, by: { role: r.by_role, name: r.by_name },
            before: r.before, after: r.after, reason: r.reason, at: r.created_at,
        })),
    });
});
