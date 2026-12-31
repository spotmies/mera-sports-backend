/**
 * Umpire scoring: group, knockout and team-tie matches (heats are in
 * umpireHeatController.js).
 *
 * Umpire (verifyUmpire): sees the matches given to them, saves a draft while
 * the match is played, then Submit final, or records a walkover / retired /
 * disqualified result. Both run the admin's own handlers, so the winner is
 * decided and moved to the next round exactly as the admin's Save & lock does.
 *
 * Admin (verifyAdmin + event access): gives matches to umpires on the event's
 * list, sets a court, and corrects a finished result.
 *
 * Every umpire write names the version it was made from (the row's
 * updated_at). A screen that is out of date is refused, never merged.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { finalizeRoundMatches, updateMatchScore } from "./matchController.js";
import { recordResult } from "./bracketController.js";
import { mirrorBracketMatches, recordMatchOutcome } from "./matchOutcomeController.js";
import { resolveEventIdByIdentifier } from "../utils/eventResolver.js";
import { heatsForUmpire, unassignHeats } from "./umpireHeatController.js";
import { entrantId, liveOutcome, revertOutcome } from "../utils/matchOutcome.js";
import { invalidateMatchesCache } from "../utils/matchesCache.js";
import {
    buildContext, umpireCategoryLabel, cleanDraft, finalizeRequest, findInBracket, finishedScore, flagOwn, groupRequest, hasStarted, isGroupRow, loadLeagues,
    loadMatchContext, logScore, notForUmpires, resultOf, runHandler, scoreOf, scoreText, scoringOf,
    sideName, sidesOf, umpirePlaysIn,
} from "../utils/umpireScoring.js";

const MAX_REASON = 300;
const MAX_COURT = 40;
const NEXT_STARTED = "The next match has started, so this result can no longer be corrected.";
const OUTCOMES = ["WALKOVER", "RETIRED", "DISQUALIFIED"];

const now = () => new Date().toISOString();
const refuse = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });
const handle = (label, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        console.error(`UMPIRE SCORING ${label} ERROR:`, err?.message || err);
        if (!res.headersSent) refuse(res, 500, "Something went wrong. Please try again.");
    }
};
const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};

// ─── What a match looks like to an umpire ────────────────────────────────────

const sideOfWinner = (row, sides) => {
    const w = entrantId(row.winner);
    if (!w) return null;
    if (w === entrantId(sides.a)) return "A";
    if (w === entrantId(sides.b)) return "B";
    return null;
};

/** The sets of a saved result; the Pool tab keeps a one-score match as two totals. */
const resultSets = (score) => {
    if (Array.isArray(score?.sets) && score.sets.length) return score.sets;
    return Number.isFinite(score?.player1) && Number.isFinite(score?.player2) && !score.outcome
        ? [{ player1: score.player1, player2: score.player2 }] : [];
};

/**
 * Who scored, per side, from a saved result: { label, a: { name: n }, b: { name: n } }, or null.
 * The Pool tab keeps the match totals at the top ({ name: n } or [{ playerName, goals }]);
 * an umpire's result keeps them set by set. Only the team list is shown, every member, 0 included.
 */
const resultGoals = (score, scoring) => {
    if (!scoring.goals || !score || score.outcome) return null;
    const read = (value, into) => {
        if (Array.isArray(value)) value.forEach((e) => { if (e?.playerName) into[e.playerName] = (into[e.playerName] || 0) + (Number(e.goals) || 0); });
        else if (value && typeof value === "object") Object.entries(value).forEach(([n, g]) => { into[n] = (into[n] || 0) + (Number(g) || 0); });
    };
    const side = (field, alt, members) => {
        const found = {};
        const filled = (v) => v && typeof v === "object" && Object.keys(v).length > 0;
        if (filled(score[field])) read(score[field], found);
        else if (filled(score.playerGoals?.[alt])) read(score.playerGoals[alt], found);
        else for (const set of score.sets || []) read(set?.[field], found);
        return Object.fromEntries(members.map((name) => [name, found[name] || 0]));
    };
    const a = side("homePlayerGoals", "home", scoring.goals.a), b = side("awayPlayerGoals", "away", scoring.goals.b);
    return Object.keys(a).length || Object.keys(b).length ? { label: scoring.goals.label, a, b } : null;
};

/** "Group A", and "· Round 2" for a later league round. */
const groupLabel = (ctx) => {
    const group = ctx.row.player_a?.group || ctx.row.player_b?.group;
    return [group ? `Group ${group}` : "Group match", ctx.groupRound > 1 ? `Round ${ctx.groupRound}` : ""].filter(Boolean).join(" · ");
};

/** ready | in_progress | waiting | setup | done | unavailable */
const statusOf = (ctx, scoring, sides) => {
    if (ctx.row.status === "COMPLETED") return "done";
    // Shown for reference only (see umpireEventMatches): the player goes through unplayed.
    if (ctx.row.status === "BYE") return "bye";
    if (notForUmpires(ctx)) return "unavailable";
    if (!sides.a || !sides.b) return "waiting";
    if (scoring.kind === "sets" && !scoring.configured) return "setup";
    if (ctx.row.umpire_draft) return "in_progress";
    return "ready";
};

const STATUS_ORDER = ["in_progress", "ready", "waiting", "setup", "unavailable", "done", "bye"];

const viewOf = (ctx) => {
    const { row, event, cat, round, rounds } = ctx;
    const sides = sidesOf(ctx);
    const scoring = scoringOf(ctx);
    const status = statusOf(ctx, scoring, sides);
    const outcome = row.score?.outcome ? { type: row.score.outcome.type, side: row.score.outcome.side } : null;
    return {
        id: row.id,
        eventId: event?.id ?? row.event_id,
        eventName: event?.name || "",
        kind: ctx.kind,
        category: umpireCategoryLabel(event, cat, ctx.league?.category_label || String(row.category_id || "")),
        round: ctx.kind === "group" ? groupLabel(ctx) : row.round_name,
        roundIndex: ctx.kind === "group" ? ctx.groupRound : Math.max(0, rounds.indexOf(round)),
        matchNumber: (Number.isInteger(row.match_index) ? row.match_index : 0) + 1,
        // Which teams' tie this single match belongs to.
        tie: row.player_a?.teamMatchupId
            ? { a: row.player_a.teamName || "", b: row.player_b?.teamName || "", number: Number(row.player_a.matchNumber) || null }
            : null,
        court: row.court || null,
        a: sides.a ? { name: sideName(sides.a) || "Player A" } : null,
        b: sides.b ? { name: sideName(sides.b) || "Player B" } : null,
        scoring,
        status,
        unavailableReason: status === "unavailable" ? notForUmpires(ctx) : null,
        draft: row.umpire_draft || null,
        result: row.status === "COMPLETED"
            ? { sets: resultSets(row.score), text: scoreText(row.score), winner: sideOfWinner(row, sides), outcome, goals: resultGoals(row.score, scoring) }
            : null,
        submittedAt: row.umpire_submitted_at || null,
        // The umpire may fix their own submitted result (not a walkover / retired / disqualified one).
        // Callers that know the later matches close it once the next one has started (closeCorrection).
        canCorrect: row.status === "COMPLETED" && Boolean(row.umpire_submitted_at) && !row.score?.outcome,
        updatedAt: row.updated_at,
    };
};

// ─── Umpire guards ───────────────────────────────────────────────────────────

const onPanel = async (eventId, umpireId) =>
    ((await read(supabaseAdmin.from("event_umpires").select("umpire_id").eq("event_id", eventId).eq("umpire_id", umpireId).limit(1))) || []).length > 0;

/** The match, if it is this umpire's and they are still on the event. */
const myMatch = async (req, res) => {
    const ctx = await loadMatchContext(req.params.matchId);
    if (!ctx || String(ctx.row.umpire_id || "") !== String(req.umpire.id)) {
        refuse(res, 404, "This match is not given to you. Ask the organiser.", "NOT_YOUR_MATCH");
        return null;
    }
    if (!(await onPanel(ctx.row.event_id, req.umpire.id))) {
        refuse(res, 403, "You are no longer on this event's umpire list.", "NOT_ON_EVENT");
        return null;
    }
    return ctx;
};

/** Everything that must hold before an umpire changes a match. */
const writable = async (ctx, req, res, { needScoring = true } = {}) => {
    const { row } = ctx;
    if (row.status === "COMPLETED") return refuse(res, 409, "This match already has a result. Ask the organiser if it needs a change.", "ALREADY_DONE"), false;
    const reason = notForUmpires(ctx);
    if (reason) return refuse(res, 400, reason, "NOT_FOR_UMPIRES"), false;
    const sides = sidesOf(ctx);
    if (!sides.a || !sides.b) return refuse(res, 409, "Both players are not known yet. Wait for the previous match.", "WAITING_FOR_PLAYERS"), false;
    const scoring = scoringOf(ctx);
    if (needScoring && scoring.kind === "sets" && !scoring.configured) {
        return refuse(res, 409, "The organiser has not set the number of sets for this round yet.", "ROUND_NOT_SET_UP"), false;
    }
    if (await umpirePlaysIn(sides, req.umpire.mobile, ctx.league?.rules?.teams || [])) {
        return refuse(res, 403, "You are playing in this match, so you cannot score it. Ask the organiser to give it to another umpire.", "OWN_MATCH"), false;
    }
    if (!req.body?.updatedAt || String(req.body.updatedAt) !== String(row.updated_at)) {
        return refuse(res, 409, "This match was changed by someone else. Reload it to see the latest.", "STALE"), false;
    }
    return true;
};

/**
 * Takes this version of the match: only one write can do so, and none after
 * anyone else (admin or umpire) has changed the row.
 */
const claim = async (row, fields) => {
    const rows = await read(
        supabaseAdmin.from("matches").update({ ...fields, updated_at: now() })
            .eq("id", row.id).eq("updated_at", row.updated_at).select("id, updated_at")
    );
    return (rows || []).length > 0 ? rows[0] : null;
};

/** The row's own copy of the players, where it has none yet. */
const missingPlayers = (row, sides) => ({
    ...(!entrantId(row.player_a) && sides.a ? { player_a: sides.a } : {}),
    ...(!entrantId(row.player_b) && sides.b ? { player_b: sides.b } : {}),
});

/**
 * Puts the winner on the next match's own row, so the next umpire's row is not
 * left empty. Save & lock does the same; this covers a result it did not move.
 */
const fillNextRow = async (ctx) => {
    const fresh = await loadMatchContext(ctx.row.id);
    const match = fresh?.found?.match;
    if (!match?.winnerTo || !match.winnerToSlot) return;
    const next = findInBracket(fresh.rounds, match.winnerTo)?.match;
    const player = next?.[match.winnerToSlot];
    if (!entrantId(player)) return;
    const column = match.winnerToSlot === "player1" ? "player_a" : "player_b";
    await read(
        supabaseAdmin.from("matches").update({ [column]: player, updated_at: now() })
            .eq("bracket_id", fresh.bracket.id).eq("bracket_match_id", String(next.id)).neq("status", "COMPLETED").select("id")
    );
};

// ─── Saving a result ─────────────────────────────────────────────────────────

/** Saves through the same handler the admin screen uses for this kind of match. */
const saveResult = async (ctx, scoring, finished) => {
    const group = ctx.kind === "group";
    const done = group
        ? await runHandler(updateMatchScore, groupRequest(ctx, scoring, scoreOf(finished)))
        : await runHandler(finalizeRoundMatches, finalizeRequest(ctx, scoring, scoreOf(finished)));
    const ok = done.status === 200 && Boolean(done.body?.success) && (group || done.body.finalizedCount > 0);
    return { ok, status: done.status, message: done.body?.message };
};

const teamIdOf = (value) => String(value?.id ?? value ?? "").trim();

/** The single matches of one team tie. */
const tieRows = async (ctx) => {
    const key = ctx.row.player_a?.teamMatchupId || ctx.row.player_b?.teamMatchupId;
    const rows = await read(supabaseAdmin.from("matches").select("*").eq("bracket_id", ctx.bracket.id).eq("round_name", ctx.row.round_name));
    return (rows || []).filter((r) => (r.player_a?.teamMatchupId || r.player_b?.teamMatchupId) === key);
};

/**
 * Who has the tie, once all its matches are finished: matches won, then sets
 * won, then points — the order the admin screen and the standings use.
 */
const tieWinner = (rows) => {
    if (!rows.length || !rows.every((r) => r.status === "COMPLETED")) return null;
    const stats = new Map();
    const of = (team) => stats.get(team) || stats.set(team, [0, 0, 0]).get(team);
    for (const r of rows) {
        const a = r.player_a?.teamId, b = r.player_b?.teamId;
        const winner = entrantId(r.winner);
        if (winner && winner === entrantId(r.player_a) && a) of(String(a))[0]++;
        if (winner && winner === entrantId(r.player_b) && b) of(String(b))[0]++;
        for (const set of r.score?.sets || []) {
            const x = Number(set.player1 || 0), y = Number(set.player2 || 0);
            if (a) of(String(a))[2] += x;
            if (b) of(String(b))[2] += y;
            if (x > y && a) of(String(a))[1]++;
            if (y > x && b) of(String(b))[1]++;
        }
    }
    const order = [...stats].sort(([, x], [, y]) => y[0] - x[0] || y[1] - x[1] || y[2] - x[2]);
    if (!order.length) return null;
    // Level on all three: the organiser decides.
    if (order[1] && order[0][1].every((v, i) => v === order[1][1][i])) return null;
    return order[0][0];
};

/** The tie itself in the draw: the match between the two teams. */
const tieInBracket = (ctx) => {
    const teams = [ctx.row.player_a?.teamId, ctx.row.player_b?.teamId].map((t) => String(t ?? ""));
    return (ctx.round?.matches || []).find((m) => teams.includes(teamIdOf(m.player1)) && teams.includes(teamIdOf(m.player2))) || null;
};

/** The match rows of these draws, with only what tells whether a match has started. */
const loadProgress = async (bracketIds) =>
    (await read(supabaseAdmin.from("matches").select("bracket_id, bracket_match_id, round_name, status, score, umpire_draft, player_a, player_b").in("bracket_id", bracketIds))) || [];

/**
 * Has the match this result leads to started? Its result can then no longer be corrected.
 * A group match leads to no single match. `progress`: loadProgress of (at least) this draw.
 */
const nextStarted = (ctx, progress) => {
    if (ctx.kind === "group" || !ctx.bracket) return false;
    const match = ctx.kind === "tie" ? tieInBracket(ctx) : ctx.found?.match;
    let next = match?.winnerTo ? findInBracket(ctx.rounds, match.winnerTo) : null;
    // Through a match nobody had to play, the winner is already in the one after it.
    while (next && liveOutcome(next.match)?.auto && next.match.winnerTo) next = findInBracket(ctx.rounds, next.match.winnerTo);
    if (!next) return false;
    if (next.match.winner && !liveOutcome(next.match)?.auto) return true;
    const rows = progress.filter((r) => String(r.bracket_id) === String(ctx.bracket.id));
    if (ctx.kind !== "tie") return rows.some((r) => String(r.bracket_match_id) === String(next.match.id) && hasStarted(r));
    const teams = [teamIdOf(match.player1), teamIdOf(match.player2)];
    return rows.some((r) => r.round_name === next.round.name && hasStarted(r)
        && [r.player_a?.teamId, r.player_b?.teamId].some((t) => t != null && teams.includes(String(t))));
};

/** Of these match rows, the ones whose result the organiser has corrected: no longer the umpire's to change. */
const correctedByAdmin = async (rows) => {
    // A correction made before the result was deleted and submitted again no longer counts.
    const submitted = new Map(rows.map((r) => [String(r.id), Date.parse(r.umpire_submitted_at)]));
    const log = await read(supabaseAdmin.from("match_score_log").select("match_id, created_at").eq("action", "admin_correct").in("match_id", [...submitted.keys()]));
    return new Set((log || []).filter((l) => !(Date.parse(l.created_at) < submitted.get(String(l.match_id)))).map((l) => String(l.match_id)));
};

/** The view, with "Correct" taken away once the next match has started or the organiser has corrected it. */
const closeCorrection = (view, ctx, progress, corrected) => {
    if (!view.canCorrect) return view;
    if (nextStarted(ctx, progress)) return { ...view, canCorrect: false, nextStarted: true };
    return corrected.has(String(ctx.row.id)) ? { ...view, canCorrect: false } : view;
};

/** Moves the winning team on, with the admin's own bracket result handler. */
const advanceTie = async (ctx) => {
    const fresh = await loadMatchContext(ctx.row.id);
    const match = tieInBracket(fresh);
    if (!match || match.winner) return;
    const winner = tieWinner(await tieRows(fresh));
    if (!winner) return;
    const slot = teamIdOf(match.player1) === winner ? "player1" : teamIdOf(match.player2) === winner ? "player2" : null;
    if (!slot) return;
    const categoryId = String(fresh.row.category_id);
    const done = await runHandler(recordResult, {
        params: { id: String(fresh.row.event_id), categoryId },
        body: {
            categoryId, categoryLabel: fresh.bracket.category, roundName: fresh.row.round_name,
            matchId: match.id, winner: slot, propagation: true,
        },
    });
    // The single match is saved either way; the admin screen can still move the team on.
    if (done.status !== 200) console.error("UMPIRE TIE ADVANCE ERROR:", done.body?.message || done.status);
};

/** After a result: move on whoever it moves on. */
const afterResult = async (ctx) => {
    if (ctx.kind === "knockout") await fillNextRow(ctx);
    if (ctx.kind === "tie") await advanceTie(ctx);
};

/**
 * Moving the winner on is secondary: the result is already saved. If it fails the
 * umpire's submit still succeeds and the admin screen can move the winner on.
 */
const moveOn = async (ctx) => {
    try {
        await afterResult(ctx);
    } catch (err) {
        console.error("UMPIRE MOVE-ON ERROR:", err?.message || err);
    }
};

const umpireBy = (req) => ({ role: "umpire", id: req.umpire.id, name: req.umpire.name });

// ─── Umpire endpoints ────────────────────────────────────────────────────────

/** One event's match rows as { ctx, view, entrants }: what the umpire sees, and who plays (for flagOwn). */
const matchItems = async (eventId, event, rows) => {
    const leagues = (rows || []).some(isGroupRow) ? await loadLeagues(eventId) : [];
    const bracketIds = [...new Set((rows || []).map((r) => r.bracket_id).filter(Boolean))];
    const brackets = bracketIds.length
        ? await read(supabaseAdmin.from("event_brackets").select("id, category, category_id, mode, bracket_data").in("id", bracketIds))
        : [];
    const byId = new Map((brackets || []).map((b) => [String(b.id), b]));
    return (rows || []).map((row) => {
        const ctx = buildContext(row, byId.get(String(row.bracket_id)) || null, event, leagues);
        const sides = sidesOf(ctx);
        const players = sides.a && sides.b ? [sides.a, sides.b] : [];
        const ids = new Set(players.map(entrantId));
        return { row, ctx, view: viewOf(ctx), entrants: [...players, ...(ctx.league?.rules?.teams || []).filter((t) => ids.has(entrantId(t)))] };
    });
};

// GET /api/umpire/events/:eventId/matches
export const umpireEventMatches = handle("LIST", async (req, res) => {
    const eventId = await resolveEventIdByIdentifier(req.params.eventId);
    if (eventId == null) return refuse(res, 404, "Event not found.");
    if (!(await onPanel(eventId, req.umpire.id))) return refuse(res, 403, "You are not on this event's umpire list.", "NOT_ON_EVENT");

    const [mine, event] = await Promise.all([
        read(supabaseAdmin.from("matches").select("*").eq("event_id", String(eventId)).eq("umpire_id", req.umpire.id)),
        read(supabaseAdmin.from("events").select("id, name, sport, sports, categories, event_format_type").eq("id", eventId).maybeSingle()),
    ]);
    // The byes of the draw rounds this umpire works in, so the round reads as the
    // admin's draw does. Never given to an umpire; nothing to score.
    const roundsOfMine = new Set((mine || []).filter((r) => r.bracket_id && !isGroupRow(r)).map((r) => `${r.bracket_id}|${r.round_name}`));
    const byeBrackets = [...new Set((mine || []).filter((r) => r.bracket_id && !isGroupRow(r)).map((r) => String(r.bracket_id)))];
    // Only a result this umpire submitted can offer "Correct", so only then the later matches matter.
    const submitted = (mine || []).filter((r) => r.umpire_submitted_at);
    const [byeRows, progress, corrected] = await Promise.all([
        byeBrackets.length ? read(supabaseAdmin.from("matches").select("*").eq("event_id", String(eventId)).eq("status", "BYE").in("bracket_id", byeBrackets)) : [],
        byeBrackets.length && submitted.some((r) => r.bracket_id) ? loadProgress(byeBrackets) : [],
        submitted.length ? correctedByAdmin(submitted) : new Set(),
    ]);
    const byes = (byeRows || []).filter((r) => !r.umpire_id && roundsOfMine.has(`${r.bracket_id}|${r.round_name}`));
    const rows = [...(mine || []), ...byes];
    const items = await matchItems(eventId, event, rows);
    for (const item of items) item.view = closeCorrection(item.view, item.ctx, progress, corrected);
    // The list is scored from directly, so it has to know this too.
    await flagOwn(items, req.umpire.mobile);
    const matches = items.map((i) => i.view)
        .sort((x, y) =>
            STATUS_ORDER.indexOf(x.status) - STATUS_ORDER.indexOf(y.status)
            || x.category.localeCompare(y.category)
            || x.roundIndex - y.roundIndex
            || x.matchNumber - y.matchNumber);
    const heats = await heatsForUmpire(req.umpire.id, eventId, req.umpire.mobile);
    res.json({ success: true, event: event ? { id: event.id, name: event.name } : null, matches, heats });
});

// GET /api/umpire/matches/:matchId
export const umpireMatch = handle("OPEN", async (req, res) => {
    const ctx = await myMatch(req, res);
    if (!ctx) return;
    const open = viewOf(ctx);
    const sides = sidesOf(ctx);
    const [ownMatch, progress, corrected] = await Promise.all([
        sides.a && sides.b ? umpirePlaysIn(sides, req.umpire.mobile, ctx.league?.rules?.teams || []) : false,
        open.canCorrect && ctx.bracket ? loadProgress([ctx.bracket.id]) : [],
        open.canCorrect ? correctedByAdmin([ctx.row]) : new Set(),
    ]);
    const view = closeCorrection(open, ctx, progress, corrected);
    res.json({ success: true, match: { ...view, ownMatch } });
});

// PUT /api/umpire/matches/:matchId/draft  { sets | winner, updatedAt }
export const umpireSaveDraft = handle("DRAFT", async (req, res) => {
    const ctx = await myMatch(req, res);
    if (!ctx || !(await writable(ctx, req, res))) return;
    const draft = { ...cleanDraft(scoringOf(ctx), req.body), savedAt: now() };
    const claimed = await claim(ctx.row, { umpire_draft: draft, umpire_draft_at: draft.savedAt });
    if (!claimed) return refuse(res, 409, "This match was changed by someone else. Reload it to see the latest.", "STALE");
    await invalidateMatchesCache(ctx.row.event_id);
    res.json({ success: true, draft, updatedAt: claimed.updated_at });
});

// POST /api/umpire/matches/:matchId/submit  { sets | winner, updatedAt }
export const umpireSubmit = handle("SUBMIT", async (req, res) => {
    const ctx = await myMatch(req, res);
    if (!ctx || !(await writable(ctx, req, res))) return;
    const scoring = scoringOf(ctx);
    const finished = finishedScore(scoring, req.body);
    if (finished.error) return refuse(res, 400, finished.error, "SCORE_INCOMPLETE");

    // Keep what was submitted as the draft until the result is in, and take the version.
    const claimed = await claim(ctx.row, {
        umpire_draft: { ...cleanDraft(scoring, req.body), savedAt: now() },
        umpire_draft_at: now(),
        ...missingPlayers(ctx.row, sidesOf(ctx)),
    });
    if (!claimed) return refuse(res, 409, "This match was changed by someone else. Reload it to see the latest.", "STALE");

    const before = resultOf(ctx.row);
    const done = await saveResult(ctx, scoring, finished);
    if (!done.ok) return refuse(res, done.status >= 500 ? 500 : 400, done.message || "The result could not be saved. Please try again.", "NOT_SAVED");

    // The result is in. Record it as the umpire's first, so a failure while moving the winner on
    // can never leave a finished match without its submitted mark and history entry.
    const [row] = await read(
        supabaseAdmin.from("matches").update({ umpire_submitted_at: now(), umpire_draft: null, umpire_draft_at: null })
            .eq("id", ctx.row.id).select("*")
    );
    await logScore({ row, action: "umpire_submit", by: umpireBy(req), before, after: resultOf(row) });
    await moveOn(ctx);
    await invalidateMatchesCache(row.event_id);
    res.json({ success: true, match: viewOf({ ...ctx, row }) });
});

// POST /api/umpire/matches/:matchId/outcome  { type, absent: "A" | "B" | "BOTH", sets?, note?, updatedAt }
export const umpireOutcome = handle("OUTCOME", async (req, res) => {
    const ctx = await myMatch(req, res);
    if (!ctx || !(await writable(ctx, req, res, { needScoring: false }))) return;
    const { type, absent, sets, note } = req.body || {};
    if (!OUTCOMES.includes(type)) return refuse(res, 400, "Choose Walkover, Retired or Disqualified.");
    const sides = sidesOf(ctx);
    const who = String(absent || "").toUpperCase();
    if (!["A", "B", "BOTH"].includes(who)) return refuse(res, 400, "Choose which player the result applies to.");

    const claimed = await claim(ctx.row, {});
    if (!claimed) return refuse(res, 409, "This match was changed by someone else. Reload it to see the latest.", "STALE");

    const before = resultOf(ctx.row);
    const done = await runHandler(recordMatchOutcome, {
        params: { matchId: ctx.row.id },
        body: {
            type,
            ...(who === "BOTH" ? { bothAbsent: true } : { absentPlayerId: entrantId(who === "A" ? sides.a : sides.b) }),
            ...(type !== "WALKOVER" && Array.isArray(sets) ? { sets } : {}),
            note: `Umpire ${req.umpire.name}${note ? `: ${String(note).trim().slice(0, 250)}` : ""}`,
        },
    });
    if (done.status !== 200 || !done.body?.success) return refuse(res, done.status >= 500 ? 500 : 400, done.body?.message || "The result could not be saved.");

    const [row] = await read(
        supabaseAdmin.from("matches").update({ umpire_submitted_at: now(), umpire_draft: null, umpire_draft_at: null })
            .eq("id", ctx.row.id).select("*")
    );
    await logScore({ row, action: "umpire_outcome", by: umpireBy(req), before, after: resultOf(row), reason: note ? String(note).slice(0, MAX_REASON) : null });
    await moveOn(ctx);
    await invalidateMatchesCache(row.event_id);
    res.json({ success: true, match: viewOf({ ...ctx, row }) });
});

/**
 * For the umpire dashboard: the last results this umpire submitted, and when
 * each result of the last 8 days was submitted (the screen counts them per day
 * in the device's own time zone). Heats are not included.
 */
export const umpireRecentResults = async (umpireId) => {
    const since = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const [recent, week] = await Promise.all([
        supabaseAdmin.from("matches").select("id, event_id, round_name, match_index, player_a, player_b, score, winner, umpire_submitted_at")
            .eq("umpire_id", umpireId).not("umpire_submitted_at", "is", null).order("umpire_submitted_at", { ascending: false }).limit(5),
        supabaseAdmin.from("matches").select("umpire_submitted_at")
            .eq("umpire_id", umpireId).gte("umpire_submitted_at", since),
    ]);
    // Before the migration the column does not exist: the dashboard still works.
    if (recent.error || week.error) return { recent: [], scoredAt: [] };
    const winnerName = (row) => {
        const w = entrantId(row.winner);
        if (!w) return null;
        if (w === entrantId(row.player_a)) return sideName(row.player_a) || null;
        if (w === entrantId(row.player_b)) return sideName(row.player_b) || null;
        return null;
    };
    return {
        recent: (recent.data || []).map((row) => ({
            id: row.id,
            eventId: row.event_id,
            round: isGroupRow(row) ? "Group match" : row.round_name,
            matchNumber: (Number.isInteger(row.match_index) ? row.match_index : 0) + 1,
            a: sideName(row.player_a) || "Player A",
            b: sideName(row.player_b) || "Player B",
            score: scoreText(row.score) || "",
            winner: winnerName(row),
            submittedAt: row.umpire_submitted_at,
        })),
        scoredAt: (week.data || []).map((r) => r.umpire_submitted_at),
    };
};

/** Counts per event for the umpire dashboard: still to score (in progress among them) and done. */
/**
 * The umpire's counts per event, for the home screen and the event list. With their mobile,
 * an unfinished match or heat they play in is `blocked`, not To score: they cannot score it
 * (as on the event page). Only unfinished matches are looked at for that.
 */
export const umpireMatchCounts = async (umpireId, mobile = null) => {
    const heats = await heatsForUmpire(umpireId, null, mobile);
    const { data, error } = await supabaseAdmin.from("matches").select("*").eq("umpire_id", umpireId);
    if (error) {
        // Before the migration the column does not exist: no counts, home still works.
        if (error.code === "42703" || error.code === "PGRST204") return new Map();
        throw error;
    }
    const own = mobile ? await ownOpenMatches(data || [], mobile) : new Set();
    const counts = new Map();
    const rows = [
        ...(data || []).map((r) => ({ event_id: r.event_id, status: r.status, umpire_draft: r.umpire_draft, own: own.has(String(r.id)) })),
        ...heats.map((h) => ({ event_id: h.eventId, status: h.status === "done" ? "COMPLETED" : "", umpire_draft: h.status === "in_progress", own: Boolean(h.ownMatch) })),
    ];
    for (const r of rows) {
        // A bye is shown for reference only; there is nothing to score (as on the event page).
        if (r.status === "BYE") continue;
        const key = String(r.event_id);
        if (!counts.has(key)) counts.set(key, { toScore: 0, done: 0, inProgress: 0, blocked: 0 });
        const c = counts.get(key);
        if (r.status === "COMPLETED") c.done++;
        else if (r.own) c.blocked++;
        else {
            c.toScore++;
            if (r.umpire_draft) c.inProgress++;
        }
    }
    return counts;
};

/** Ids of the unfinished matches (of these rows) the umpire plays in. */
const ownOpenMatches = async (rows, mobile) => {
    const open = rows.filter((r) => r.status !== "COMPLETED" && r.status !== "BYE");
    const own = new Set();
    if (!open.length) return own;
    const byEvent = new Map();
    for (const r of open) {
        const key = String(r.event_id);
        if (!byEvent.has(key)) byEvent.set(key, []);
        byEvent.get(key).push(r);
    }
    const events = await read(supabaseAdmin.from("events").select("id, name, sport, sports, categories, event_format_type").in("id", [...byEvent.keys()]));
    for (const [eventId, list] of byEvent) {
        const event = (events || []).find((e) => String(e.id) === eventId) || null;
        const items = await matchItems(eventId, event, list);
        await flagOwn(items, mobile);
        for (const i of items) if (i.view.ownMatch) own.add(String(i.row.id));
    }
    return own;
};

// ─── Admin: giving matches to umpires ────────────────────────────────────────

const adminBy = async (user) => {
    const u = await read(supabaseAdmin.from("users").select("name").eq("id", user.id).maybeSingle());
    return { role: user.role, id: user.id, name: u?.name || "Admin" };
};

const umpireForEvent = async (umpireId, eventId) => {
    const umpire = await read(supabaseAdmin.from("umpires").select("id, name, active").eq("id", umpireId).maybeSingle());
    if (!umpire) return { error: [404, "Umpire not found."] };
    if (!umpire.active) return { error: [409, "This umpire is turned off."] };
    if (!(await onPanel(eventId, umpireId))) return { error: [409, "Add this umpire on the event's Umpires tab first."] };
    return { umpire };
};

const cleanCourt = (value) => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_COURT);
    return text || null;
};

/** Changes umpire and/or court on one loaded match. Returns [status, message] on refusal. */
const assignOne = async (ctx, { setUmpire, umpireId, setCourt, court }, by) => {
    const { row } = ctx;
    const reason = notForUmpires(ctx);
    if (reason) return { refused: [400, reason] };
    const updates = {};
    let umpireName = null;
    if (setUmpire) {
        const next = umpireId ? String(umpireId) : null;
        if (String(row.umpire_id || "") !== String(next || "")) {
            if (row.status === "COMPLETED") return { refused: [409, "This match already has a result."] };
            if (next) {
                const found = await umpireForEvent(next, row.event_id);
                if (found.error) return { refused: found.error };
                umpireName = found.umpire.name;
            }
            Object.assign(updates, { umpire_id: next, umpire_draft: null, umpire_draft_at: null });
        }
    }
    if (setCourt) {
        const c = cleanCourt(court);
        if ((row.court || null) !== c) updates.court = c;
    }
    if (Object.keys(updates).length === 0) return { row };
    const [saved] = await read(supabaseAdmin.from("matches").update({ ...updates, updated_at: now() }).eq("id", row.id).select("*"));
    if ("umpire_id" in updates) {
        await logScore({
            row: saved,
            action: updates.umpire_id ? "assign" : "unassign",
            by,
            before: { umpireId: row.umpire_id || null },
            after: { umpireId: updates.umpire_id, umpireName },
        });
    }
    return { row: saved };
};

// PATCH /api/admin/umpire-assignments/:matchId  { umpireId?: string | null, court?: string }
export const assignMatchUmpire = handle("ASSIGN", async (req, res) => {
    const ctx = await loadMatchContext(req.params.matchId);
    if (!ctx) return refuse(res, 404, "Match not found.");
    const body = req.body || {};
    const result = await assignOne(ctx, {
        setUmpire: "umpireId" in body, umpireId: body.umpireId,
        setCourt: "court" in body, court: body.court,
    }, await adminBy(req.user));
    if (result.refused) return refuse(res, result.refused[0], result.refused[1]);
    await invalidateMatchesCache(ctx.row.event_id);
    res.json({ success: true, match: result.row });
});

// POST /api/admin/umpire-assignments  { eventId, matchIds: [], umpireId: string | null }
// A whole round at once. Matches that already have a result, byes, and
// matches that are not for umpires are skipped and listed.
export const assignMatchesUmpire = handle("ASSIGN MANY", async (req, res) => {
    const { matchIds, umpireId } = req.body || {};
    const eventId = await resolveEventIdByIdentifier(req.body?.eventId);
    if (eventId == null) return refuse(res, 404, "Event not found.");
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!Array.isArray(matchIds) || matchIds.length === 0 || matchIds.length > 256 || !matchIds.every((id) => UUID.test(String(id)))) {
        return refuse(res, 400, "Choose the matches to assign.");
    }
    if (umpireId) {
        const found = await umpireForEvent(String(umpireId), eventId);
        if (found.error) return refuse(res, found.error[0], found.error[1]);
    }
    const rows = await read(supabaseAdmin.from("matches").select("*").in("id", matchIds.map(String)));
    if ((rows || []).some((r) => String(r.event_id) !== String(eventId))) return refuse(res, 400, "Some of these matches belong to another event.");

    const [event, brackets] = await Promise.all([
        read(supabaseAdmin.from("events").select("id, name, sport, sports, categories, event_format_type").eq("id", eventId).maybeSingle()),
        read(supabaseAdmin.from("event_brackets").select("id, category, category_id, mode, bracket_data").in("id", [...new Set(rows.map((r) => r.bracket_id).filter(Boolean))])),
    ]);
    const byId = new Map((brackets || []).map((b) => [String(b.id), b]));
    const by = await adminBy(req.user);
    let changed = 0;
    const skipped = [];
    for (const row of rows) {
        const ctx = buildContext(row, byId.get(String(row.bracket_id)) || null, event);
        if (row.status === "COMPLETED" || row.status === "BYE") { skipped.push({ matchId: row.id, reason: "already decided" }); continue; }
        const result = await assignOne(ctx, { setUmpire: true, umpireId: umpireId || null }, by);
        if (result.refused) skipped.push({ matchId: row.id, reason: result.refused[1] });
        else if (result.row !== row) changed++;
    }
    await invalidateMatchesCache(eventId);
    res.json({ success: true, changed, skipped });
});

/** Takes the umpire off their unfinished matches (removed from an event, or turned off). */
export const unassignUnfinished = async ({ umpireId, eventId = null }) => {
    const heats = await unassignHeats({ umpireId, eventId });
    let query = supabaseAdmin.from("matches").update({ umpire_id: null, updated_at: now() })
        .eq("umpire_id", umpireId).neq("status", "COMPLETED");
    if (eventId != null) query = query.eq("event_id", String(eventId));
    const { data, error } = await query.select("id, event_id");
    if (error) {
        if (error.code === "42703" || error.code === "PGRST204") return heats; // before the migration
        throw error;
    }
    for (const e of new Set((data || []).map((r) => r.event_id))) await invalidateMatchesCache(e);
    return (data || []).length + heats;
};

// ─── Admin: correcting a finished result ─────────────────────────────────────

const saveBracket = async (bracket) => {
    const { error } = await supabaseAdmin.from("event_brackets")
        .update({ bracket_data: bracket.bracket_data, draw_data: bracket.bracket_data, updated_at: now() })
        .eq("id", bracket.id);
    if (error) throw error;
};

// POST /api/admin/match-corrections/:matchId  { sets | winner, updatedAt? }
// Only until the next match has started. Same winner: the score is replaced.
// Different winner: the old winner is taken out of the next match and the new one put in.
export const correctMatchResult = handle("CORRECT", async (req, res) => {
    const ctx = await loadMatchContext(req.params.matchId);
    if (!ctx) return refuse(res, 404, "Match not found.");
    // The form was opened on an older result: someone has corrected it since.
    if (req.body?.updatedAt && String(req.body.updatedAt) !== String(ctx.row.updated_at)) {
        return refuse(res, 409, "This match was changed by someone else. Close this and open it again to see the latest.", "STALE");
    }
    await applyCorrection(ctx, req, res, await adminBy(req.user), "admin_correct");
});

// POST /api/umpire/matches/:matchId/correct  { sets | winner, updatedAt }
// The umpire fixes a mistake in a result they submitted, by the same rules as the organiser's
// correction (only until the next match has started). Not once the organiser
// has corrected it, or for a walkover / retired / disqualified result.
export const umpireCorrect = handle("UMPIRE CORRECT", async (req, res) => {
    const ctx = await myMatch(req, res);
    if (!ctx) return;
    const { row } = ctx;
    if (row.status !== "COMPLETED" || !row.umpire_submitted_at) return refuse(res, 409, "Only a result you submitted can be corrected here.", "CANNOT_CORRECT");
    if (String(req.body?.updatedAt || "") !== String(row.updated_at)) return refuse(res, 409, "This match was changed by someone else. Reload it to see the latest.", "STALE");
    const sides = sidesOf(ctx);
    const [plays, corrected] = await Promise.all([
        sides.a && sides.b ? umpirePlaysIn(sides, req.umpire.mobile, ctx.league?.rules?.teams || []) : false,
        correctedByAdmin([row]),
    ]);
    if (plays) return refuse(res, 403, "You are playing in this match, so you cannot score it.", "OWN_MATCH");
    if (corrected.size) return refuse(res, 409, "The organiser has corrected this result. Ask them if it needs another change.", "CANNOT_CORRECT");
    await applyCorrection(ctx, req, res, umpireBy(req), "umpire_correct");
});

/** The very same score as saved, so there is nothing to correct. */
const sameResult = (row, scoring, finished) => {
    const goals = (map) => Object.entries(map || {}).filter(([, n]) => Number(n)).map(([name, n]) => [name, Number(n)]).sort(([x], [y]) => x.localeCompare(y));
    const plain = (sets) => JSON.stringify((sets || []).map((s) => [Number(s?.player1), Number(s?.player2), goals(s?.homePlayerGoals), goals(s?.awayPlayerGoals)]));
    const next = scoreOf(finished);
    return plain(resultSets(row.score)) === plain(next.sets)
        && JSON.stringify(resultGoals(row.score, scoring)) === JSON.stringify(resultGoals(next, scoring));
};

/** The winner already stands in the next match (or this is the last one): only the score is left to save. */
const winnerIsMovedOn = (ctx) => {
    const match = ctx.found?.match;
    if (!match?.winner || entrantId(match[match.winner]) !== entrantId(ctx.row.winner)) return false;
    if (!match.winnerTo) return ctx.found.roundIndex === ctx.rounds.length - 1;
    const next = findInBracket(ctx.rounds, match.winnerTo)?.match;
    return Boolean(next && match.winnerToSlot && entrantId(next[match.winnerToSlot]) === entrantId(ctx.row.winner));
};

const applyCorrection = async (ctx, req, res, by, action) => {
    const { row } = ctx;
    // Not asked for any more; a page opened before that change may still send one.
    const reason = String(req.body?.reason || "").trim().slice(0, MAX_REASON) || null;
    if (row.status !== "COMPLETED") return refuse(res, 409, "Only a finished match can be corrected.");
    if (row.score?.outcome) return refuse(res, 409, "This is a walkover, retired or disqualified result. Use Undo on it instead.");
    const notHere = notForUmpires(ctx);
    if (notHere) return refuse(res, 400, notHere);

    const sides = sidesOf(ctx);
    if (!sides.a || !sides.b) return refuse(res, 409, "The players of this match are not known.");
    const scoring = scoringOf(ctx);
    const finished = finishedScore(scoring, req.body);
    if (finished.error) return refuse(res, 400, finished.error);

    const oldWinner = sideOfWinner(row, sides);
    const winnerChanged = finished.winner !== oldWinner;
    const before = resultOf(row);
    if (!winnerChanged && sameResult(row, scoring, finished)) return refuse(res, 400, "The score is the same as before, so there is nothing to correct.", "NO_CHANGE");
    const progress = ctx.bracket ? await loadProgress([ctx.bracket.id]) : [];
    if (nextStarted(ctx, progress)) return refuse(res, 409, NEXT_STARTED, "NEXT_PLAYED");

    // Same winner, already in the next match: nobody moves, so the score is all there is to
    // save. The full Save & lock below reads and writes the whole draw again.
    if (ctx.kind === "knockout" && !winnerChanged && winnerIsMovedOn(ctx)) {
        const rows = await read(
            supabaseAdmin.from("matches").update({ score: { ...scoreOf(finished), winnerMode: scoring.winnerMode }, updated_at: now() })
                .eq("id", row.id).eq("updated_at", row.updated_at).select("*")
        );
        if (!rows?.length) return refuse(res, 409, "This match was changed by someone else. Reload it to see the latest.", "STALE");
        await Promise.all([
            logScore({ row: rows[0], action, by, before, after: resultOf(rows[0]), reason }),
            invalidateMatchesCache(row.event_id),
        ]);
        return res.json({ success: true, match: rows[0], winnerChanged });
    }

    // What has to be taken back out of the draw before the new score goes in.
    let revert = null; // the bracket match whose winner is withdrawn
    if (ctx.kind === "knockout" && winnerChanged) {
        revert = ctx.found.match;
    }
    if (ctx.kind === "tie") {
        const tie = tieInBracket(ctx);
        if (tie?.winner) {
            const swapped = (await tieRows(ctx)).map((r) => (r.id === row.id
                ? { ...r, score: scoreOf(finished), winner: finished.winner ? entrantId(finished.winner === "A" ? sides.a : sides.b) : null }
                : r));
            if (tieWinner(swapped) !== teamIdOf(tie[tie.winner])) {
                const next = tie.winnerTo ? findInBracket(ctx.rounds, tie.winnerTo) : null;
                if (next) {
                    const winnerTeam = teamIdOf(tie[tie.winner]);
                    const later = progress.filter((m) => m.round_name === next.round.name);
                    if (next.match.winner || later.some((m) => [m.player_a?.teamId, m.player_b?.teamId].map(String).includes(winnerTeam))) {
                        return refuse(res, 409, "The winning team's next round is already set up, so the tie's winner cannot change.", "NEXT_PLAYED");
                    }
                }
                revert = tie;
            }
        }
    }

    if (revert) {
        const played = new Set(progress.filter((m) => m.status === "COMPLETED" && !m.score?.outcome?.auto && String(m.bracket_match_id) !== String(revert.id)).map((m) => String(m.bracket_match_id)));
        const reverted = revertOutcome(ctx.rounds, revert.id, (id) => played.has(id));
        if (!reverted.ok) return refuse(res, 409, reverted.message, "NEXT_PLAYED");
        await saveBracket(ctx.bracket);
        const touched = reverted.touched.filter((id) => id !== String(revert.id));
        await mirrorBracketMatches({ bracket: ctx.bracket, matchIds: touched, eventId: row.event_id, categoryId: row.category_id });
        if (touched.length) {
            // A draft typed for the old pairing no longer applies.
            await read(supabaseAdmin.from("matches").update({ umpire_draft: null, umpire_draft_at: null })
                .eq("bracket_id", ctx.bracket.id).in("bracket_match_id", touched).select("id"));
        }
    }
    // A knockout match is scored afresh when its winner changes.
    const reopen = ctx.kind !== "group" && winnerChanged;
    if (reopen) await read(supabaseAdmin.from("matches").update({ status: "SCHEDULED", winner: null, score: null, updated_at: now() }).eq("id", row.id).select("id"));

    const done = await saveResult(ctx, scoring, finished);
    if (!done.ok) {
        if (reopen) {
            // Put the old result back rather than leave the match open.
            await read(supabaseAdmin.from("matches").update({ status: "COMPLETED", winner: row.winner ?? null, score: row.score ?? null, umpire_submitted_at: row.umpire_submitted_at ?? null, updated_at: now() }).eq("id", row.id).select("id"));
        }
        return refuse(res, 400, done.message || "The correction could not be saved.");
    }
    // Moving the winner on writes later matches only, never this row.
    // Reopening it dropped the umpire's "submitted" mark (a database trigger does): it is still their result.
    const thisRow = reopen && row.umpire_submitted_at
        ? supabaseAdmin.from("matches").update({ umpire_submitted_at: row.umpire_submitted_at }).eq("id", row.id).select("*").maybeSingle()
        : supabaseAdmin.from("matches").select("*").eq("id", row.id).maybeSingle();
    const [saved] = await Promise.all([
        read(thisRow),
        afterResult(ctx),
    ]);
    await Promise.all([
        logScore({ row: saved, action, by, before, after: resultOf(saved), reason }),
        invalidateMatchesCache(row.event_id),
    ]);
    res.json({ success: true, match: saved, winnerChanged });
};

// ─── Admin: taking results back ──────────────────────────────────────────────

const MAX_RESET = 300;

// POST /api/admin/matches/:eventId/reset-results  { matchIds }
// Deletes the results of knockout matches or team ties, one or a whole round: each match can be
// played again, and its winner leaves the next match. All or nothing, and only while the next
// round has no scores (team ties: while it is not created). The players, umpires and courts stay.
export const resetMatchResults = handle("RESET", async (req, res) => {
    const eventId = await resolveEventIdByIdentifier(req.params.eventId);
    const ids = [...new Set((Array.isArray(req.body?.matchIds) ? req.body.matchIds : []).map(String))];
    if (!ids.length || ids.length > MAX_RESET) return refuse(res, 400, "Choose the matches to reset.");
    const [found, by] = await Promise.all([
        read(supabaseAdmin.from("matches").select("*").eq("event_id", String(eventId)).in("id", ids)),
        adminBy(req.user),
    ]);
    if ((found || []).length !== ids.length) return refuse(res, 404, "Some of these matches are gone. Refresh the page and try again.");
    if (found.some((r) => isGroupRow(r) || !r.bracket_id) || new Set(found.map((r) => String(r.bracket_id))).size > 1) {
        return refuse(res, 400, "Only knockout results of one draw can be deleted here.");
    }
    // A bye, and a walkover that follows from an earlier match, are not results of their own.
    const rows = found.filter((r) => r.status !== "BYE" && !r.score?.outcome?.auto);
    if (rows.some((r) => r.score?.outcome)) return refuse(res, 409, "This includes a walkover, retired or disqualified result. Use Undo on it first.");
    if (!rows.length) return refuse(res, 409, "There is no result to delete.");

    const first = await loadMatchContext(rows[0].id);
    const { bracket, event } = first || {};
    if (bracket?.mode !== "BRACKET" || !first.rounds.length) return refuse(res, 409, "The draw of these matches is gone. Generate the matches again.");
    const progress = await loadProgress([bracket.id]);
    const contexts = rows.map((row) => buildContext(row, bracket, event));
    if (contexts.some((ctx) => ctx.row.status === "COMPLETED" && nextStarted(ctx, progress))) {
        return refuse(res, 409, "The next match has started, so this result can no longer be deleted.", "NEXT_PLAYED");
    }

    const rounds = first.rounds;
    for (const { row } of contexts) {
        const index = row.status === "COMPLETED" ? rounds.findIndex((r) => r?.name === row.round_name) : -1;
        const next = index >= 0 ? rounds[index + 1]?.name : null;
        const nextRows = next ? progress.filter((m) => m.round_name === next) : [];
        // The next round of a team league holds the line-ups of the teams that won.
        if (first.kind === "tie" && nextRows.length) {
            return refuse(res, 409, `${next} matches are already created. Reset that round first.`, "NEXT_CREATED");
        }
        if (nextRows.some(hasStarted)) return refuse(res, 409, `${next} already has scores. Delete those scores first.`, "NEXT_PLAYED");
    }

    const own = new Set(rows.map((r) => String(r.bracket_match_id)));
    const played = new Set(progress.filter((m) => m.status === "COMPLETED" && !m.score?.outcome?.auto).map((m) => String(m.bracket_match_id)));
    const touched = new Set();
    let changed = false;
    for (const ctx of contexts) {
        if (ctx.row.status !== "COMPLETED") continue;
        const match = ctx.kind === "tie" ? tieInBracket(ctx) : ctx.found?.match;
        if (!match) continue; // the draw was rebuilt: only the row is left to clear
        if (ctx.kind === "tie") {
            if (!match.winner) continue;
        } else if (!match.winner) {
            // Half saved: the row has a winner the draw does not show. Name it, so it is taken out of the next match too.
            const winner = entrantId(ctx.row.winner);
            if (winner) match.winner = entrantId(match.player1) === winner ? "player1" : entrantId(match.player2) === winner ? "player2" : null;
        }
        const reverted = revertOutcome(rounds, match.id, (id) => played.has(id));
        if (!reverted.ok) return refuse(res, 409, reverted.message, "NEXT_PLAYED");
        delete match.score;
        delete match.sets;
        changed = true;
        for (const id of reverted.touched) if (!own.has(id)) touched.add(id);
    }

    if (changed) {
        await saveBracket(bracket);
        if (first.kind !== "tie") await mirrorBracketMatches({ bracket, matchIds: [...touched], eventId: rows[0].event_id, categoryId: rows[0].category_id });
    }
    const cleared = await read(
        supabaseAdmin.from("matches")
            .update({ status: "SCHEDULED", winner: null, score: null, umpire_draft: null, umpire_draft_at: null, umpire_submitted_at: null, updated_at: now() })
            .in("id", rows.map((r) => r.id)).select("*")
    );
    await Promise.all([
        ...rows.filter((r) => r.status === "COMPLETED").map((row) => logScore({ row, action: "admin_reset", by, before: resultOf(row) })),
        invalidateMatchesCache(rows[0].event_id),
    ]);
    res.json({ success: true, matches: cleared, resetCount: cleared.length });
});

// GET /api/admin/match-score-log/:matchId
// The match's history, plus what a correction form needs.
export const matchScoreLog = handle("LOG", async (req, res) => {
    const ctx = await loadMatchContext(req.params.matchId);
    if (!ctx) return refuse(res, 404, "Match not found.");
    const view = viewOf(ctx);
    const rows = await read(supabaseAdmin.from("match_score_log").select("*").eq("match_id", req.params.matchId).order("created_at", { ascending: false }));
    res.json({
        success: true,
        match: { a: view.a, b: view.b, scoring: view.scoring, result: view.result, updatedAt: view.updatedAt },
        log: (rows || []).map((r) => ({
            id: r.id,
            action: r.action,
            by: { role: r.by_role, name: r.by_name },
            before: r.before ? { ...r.before, text: scoreText(r.before.score) } : null,
            after: r.after ? { ...r.after, text: scoreText(r.after.score) } : null,
            reason: r.reason,
            at: r.created_at,
        })),
    });
});
