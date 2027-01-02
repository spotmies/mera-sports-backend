/**
 * Umpire scoring: what a match is, whether an umpire may score it, and the
 * result it would give.
 *
 * Three kinds of match:
 *   group     a league / pool match (round_name LEAGUE), team-tie matches
 *             included. A level result is a draw. Saved the way the admin's
 *             League screen saves it (matchController.updateMatchScore).
 *   knockout  a bracket match. Saved through the admin's own Save & lock
 *             (matchController.finalizeRoundMatches), which moves the winner on.
 *   tie       one match of a team tie in a knockout. Saved like knockout; the
 *             team that wins the tie is moved on once all its matches are done.
 *
 * Results are never written here.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { entrantId } from "./matchOutcome.js";
import { cleanMobileDigits } from "./phone.js";

export const MAX_SCORE = 9999;
const MAX_SETS = 9;

const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};
const lower = (v) => String(v ?? "").toLowerCase();

export const findInBracket = (rounds, id) => {
    for (const [roundIndex, round] of (rounds || []).entries()) {
        const matchIndex = (round?.matches || []).findIndex((m) => String(m?.id) === String(id));
        if (matchIndex >= 0) return { match: round.matches[matchIndex], round, roundIndex, matchIndex };
    }
    return null;
};

/** "U-15 · Male · Singles" */
export const categoryLabel = (cat, fallback = "") => {
    if (!cat) return fallback;
    return [cat.category || cat.name, cat.gender, cat.matchType || cat.match_type].filter(Boolean).join(" · ") || fallback;
};

/**
 * The category as umpires see it. In a multi-sport event the sport comes first
 * ("Marathon · All · Mixed · Singles"): two sports may have a category of the same
 * name, and the umpire screens group matches by this label.
 */
export const umpireCategoryLabel = (event, cat, fallback = "") => {
    const label = categoryLabel(cat, fallback);
    const sports = Array.isArray(event?.sports) ? event.sports : [];
    if (sports.length < 2 || !cat) return label;
    const stored = sports.find((s) => s?.key && s.key === cat.sportKey);
    const sport = String(cat.sportName || stored?.sport || stored?.name || "").trim().replace(/\b\w/g, (c) => c.toUpperCase());
    return sport ? `${sport} · ${label}` : label;
};

/** Same rule as the admin and public sites: an unnamed team is "Ravi & Raju & ... (Captain)"; long ones show as "<Captain>'s team". */
export const compactTeamName = (name) => {
    const text = String(name ?? "").trim();
    const m = text.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
    const parts = (m ? m[1] : text).split(/\s+&\s+/).filter(Boolean);
    if (parts.length < 3) return text;
    const captain = (m ? m[2] : parts[0]).trim();
    return captain ? `${captain}'s team` : text;
};

export const sideName = (p) => {
    const name = sideNameRaw(p);
    return compactTeamName(name);
};

const sideNameRaw = (p) => {
    if (!p || typeof p !== "object") return "";
    if (p.name) return String(p.name);
    const members = Array.isArray(p.members) ? p.members.map((m) => m?.name).filter(Boolean) : [];
    if (members.length) return members.join(" & ");
    return [p.first_name, p.last_name].filter(Boolean).join(" ") || p.team_name || p.teamName || "";
};

const sportNameOf = (event, cat) => {
    const sports = Array.isArray(event?.sports) ? event.sports : [];
    if (sports.length === 1) return lower(sports[0]?.sport || sports[0]?.name);
    if (sports.length > 1 && cat?.sportKey) {
        const s = sports.find((x) => x?.key === cat.sportKey);
        if (s) return lower(s.sport || s.name);
    }
    return null;
};

/** Same rule as the admin Scoreboard (sportRules.isChessForScoreboard). */
export const isChess = (event, cat, categoryId) => {
    const only = sportNameOf(event, cat);
    if (only !== null) return only.includes("chess");
    return [categoryLabel(cat), categoryId, event?.name, event?.sport, cat?.sportName].some((t) => lower(t).includes("chess"));
};

const isTeamLeagueBracket = (data) =>
    Boolean(data?.isTeamLeague || data?.leagueMode === "team" || (Array.isArray(data?.leagueTeams) && data.leagueTeams.length > 0));
const isPoolBracket = (data) => {
    const from = data?.createdFrom || data?.created_from;
    return from === "pool" || (!from && data?.sourceRound !== undefined && data?.sourceRound !== null);
};

/**
 * Everything about one match: the row, its bracket and bracket match, the
 * event, the category and the round's sets set-up.
 */
export const loadMatchContext = async (matchId) => {
    const row = await read(supabaseAdmin.from("matches").select("*").eq("id", matchId).maybeSingle());
    if (!row) return null;
    const [bracket, event, leagues] = await Promise.all([
        row.bracket_id
            ? read(supabaseAdmin.from("event_brackets").select("id, category, category_id, mode, bracket_data").eq("id", row.bracket_id).maybeSingle())
            : null,
        read(supabaseAdmin.from("events").select("id, name, sport, sports, categories, event_format_type").eq("id", row.event_id).maybeSingle()),
        isGroupRow(row) ? loadLeagues(row.event_id) : null,
    ]);
    return buildContext(row, bracket, event, leagues);
};

export const isGroupRow = (row) => lower(row?.round_name).trim() === "league";
export const loadLeagues = async (eventId) =>
    (await read(supabaseAdmin.from("leagues").select("category_id, category_label, participants, rules").eq("event_id", eventId))) || [];

/** Round 2 and later of a league are saved as "<categoryId>_R2". */
const splitRound = (categoryId) => {
    const text = String(categoryId ?? "");
    const m = /^(.*)_R(\d+)$/i.exec(text);
    return m ? { base: m[1], round: Number(m[2]) } : { base: text, round: 1 };
};

/** The same, for rows already loaded (lists). */
export const buildContext = (row, bracket, event, leagues = null) => {
    const data = bracket?.bracket_data || null;
    const rounds = Array.isArray(data?.rounds) ? data.rounds : [];
    const { base, round: groupRound } = splitRound(row.category_id);
    const categories = Array.isArray(event?.categories) ? event.categories : [];
    const cat = categories.find((c) => String(c?.id) === String(row.category_id))
        || categories.find((c) => String(c?.id) === base) || null;
    const league = (leagues || []).find((l) => String(l.category_id) === String(row.category_id)) || null;
    const found = row.bracket_match_id ? findInBracket(rounds, row.bracket_match_id) : null;
    const round = found?.round || rounds.find((r) => lower(r?.name).trim() === lower(row.round_name).trim()) || null;
    const kind = isGroupRow(row) ? "group"
        : row.player_a?.teamMatchupId || row.player_b?.teamMatchupId ? "tie" : "knockout";
    return { row, bracket, data, rounds, event, cat, found, round, kind, league, groupRound };
};

/** Why an umpire cannot be given this match at all, or null. */
export const notForUmpires = (ctx) => {
    const { row, bracket, data, found, kind } = ctx;
    if (row.status === "BYE") return "A bye has no match to score.";
    if (kind === "group") return null;
    if (!bracket || bracket.mode !== "BRACKET" || !data) return "Only draw and group matches can be given to umpires.";
    if (kind === "tie") return null;
    if (isTeamLeagueBracket(data)) return "Give the single matches of this team tie to umpires, not the tie itself.";
    if (!row.bracket_match_id || !found) return "This match is no longer in the draw. Generate the matches again.";
    return null;
};

/** The two sides as the result is stored: player1 of a set = player_a. */
export const sidesOf = (ctx) => {
    const { row, found } = ctx;
    const a = entrantId(row.player_a) ? row.player_a : found?.match?.player1 || null;
    const b = entrantId(row.player_b) ? row.player_b : found?.match?.player2 || null;
    return { a: entrantId(a) ? a : null, b: entrantId(b) ? b : null };
};

const sportText = (ctx) => lower(sportNameOf(ctx.event, ctx.cat) ?? [ctx.event?.sport, ctx.event?.name, categoryLabel(ctx.cat)].join(" "));
const WINNER_MODES = ["set_based", "score_based", "match_based"];

export const memberNames = (p) => (Array.isArray(p?.members) ? p.members : Array.isArray(p?.team_members) ? p.team_members : [])
    .map((m) => (typeof m === "string" ? m : m?.name || [m?.first_name, m?.last_name].filter(Boolean).join(" ")))
    .map((n) => String(n || "").trim())
    .filter(Boolean);

/** The admin screens' rule for which events run their group matches on the Pool tab. */
const LEGACY_POOL_SPORTS = ["football", "soccer", "hockey", "basketball", "volleyball"];
export const isPoolGroup = (ctx) => {
    if (ctx.kind !== "group") return false;
    const sports = Array.isArray(ctx.event?.sports) ? ctx.event.sports : [];
    if (sports.length > 1) return sports.find((s) => s?.key === ctx.cat?.sportKey)?.format === "pool";
    const format = ctx.event?.event_format_type;
    if (format === null || format === undefined) return LEGACY_POOL_SPORTS.includes(lower(ctx.event?.sport));
    return format === "pool";
};

/** A side's players as saved with the pool (captain first); [] when it has no team list. */
const poolRoster = (ctx, side) => {
    const entry = (ctx.league?.participants || []).find((p) => String(p?.id) === String(entrantId(side)));
    const names = [entry?.captain, ...memberNames(entry)].map((n) => String(n || "").trim()).filter(Boolean);
    return names.filter((n, i) => names.findIndex((x) => lower(x) === lower(n)) === i); // first spelling wins, as on the Pool tab
};

const goalLabel = (sport) => (sport.includes("basketball") ? "points" : "goals");

/**
 * Where the admin screen asks who scored, the umpire is asked too: team
 * knockouts made from pools (one score), volleyball teams (every set), and
 * pool group matches for each side that has a team list.
 */
const goalsOf = (ctx, selectedSets) => {
    if (isPoolGroup(ctx)) {
        const sides = sidesOf(ctx);
        const a = poolRoster(ctx, sides.a), b = poolRoster(ctx, sides.b);
        return a.length || b.length ? { label: goalLabel(sportText(ctx)), a, b } : null;
    }
    if (ctx.kind !== "knockout") return null;
    const sport = sportText(ctx);
    const volleyball = sport.includes("volleyball");
    const pool = isPoolBracket(ctx.data);
    if (!volleyball && !(pool && selectedSets === 1)) return null;
    // The bracket copy carries the team members; the match row usually does not.
    const a = memberNames(ctx.found?.match?.player1).length ? ctx.found.match.player1 : ctx.row.player_a;
    const b = memberNames(ctx.found?.match?.player2).length ? ctx.found.match.player2 : ctx.row.player_b;
    const swapped = entrantId(ctx.row.player_a) && entrantId(a) !== entrantId(ctx.row.player_a) && entrantId(b) === entrantId(ctx.row.player_a);
    const sideA = [...new Set(memberNames(swapped ? b : a))], sideB = [...new Set(memberNames(swapped ? a : b))];
    if (!sideA.length || !sideB.length) return null;
    return { label: goalLabel(sport), a: sideA, b: sideB };
};

/** How this match is scored: chess (winner only) or sets, and the set-up. */
export const scoringOf = (ctx) => {
    const allowDraw = ctx.kind === "group";
    if (isChess(ctx.event, ctx.cat, ctx.row.category_id)) return { kind: "chess", selectedSets: 1, winnerMode: "set_based", allowDraw };
    const set = (selectedSets, winnerMode) => ({
        kind: "sets", configured: true, allowDraw,
        selectedSets: Math.min(selectedSets, MAX_SETS),
        winnerMode: WINNER_MODES.includes(winnerMode) ? winnerMode : "set_based",
    });
    if (ctx.kind === "group") {
        if (!ctx.league) return { kind: "sets", configured: false, allowDraw };
        const n = Number(ctx.league.rules?.setsPerMatch);
        const perMatch = Number.isInteger(n) && n > 0 ? n : 1;
        // A pool match is one score each; only volleyball pools are played in sets.
        const pool = isPoolGroup(ctx);
        const scoring = pool && !sportText(ctx).includes("volleyball") ? set(1, "set_based") : set(perMatch, ctx.league.rules?.winnerMode);
        const goals = pool ? goalsOf(ctx, scoring.selectedSets) : null;
        return goals ? { ...scoring, goals } : scoring;
    }
    const cfg = ctx.round?.setsConfig || null;
    const selectedSets = Number(cfg?.selectedSets);
    // Knockouts made from pools are one score each (volleyball keeps its sets).
    if (ctx.kind === "knockout" && isPoolBracket(ctx.data) && !sportText(ctx).includes("volleyball")) {
        const scoring = set(1, "set_based");
        const goals = goalsOf(ctx, 1);
        return goals ? { ...scoring, goals } : scoring;
    }
    if (!Number.isInteger(selectedSets) || selectedSets < 1) {
        // A team tie is one set unless the round says otherwise, as on the admin screen.
        return ctx.kind === "tie" ? set(1, "set_based") : { kind: "sets", configured: false, allowDraw };
    }
    const scoring = set(selectedSets, cfg?.winnerMode);
    const goals = goalsOf(ctx, scoring.selectedSets);
    return goals ? { ...scoring, goals } : scoring;
};

const toInt = (v) => {
    if (v === "" || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isInteger(n) ? n : NaN;
};

/** { "Asha": 2 } with only this team's members and whole numbers; null when something is off. */
const goalMap = (value, members) => {
    const out = {};
    for (const [name, raw] of Object.entries(value && typeof value === "object" ? value : {})) {
        const n = toInt(raw);
        if (n === null || n === 0) continue;
        if (!members.includes(name) || Number.isNaN(n) || n < 0 || n > MAX_SCORE) return null;
        out[name] = n;
    }
    return out;
};

/**
 * A finished score, checked the way the admin screens check it before saving:
 *   Matches (match_based): sets in order until one side has won the majority;
 *     later sets are ignored.
 *   Sets / Scores: every set must be filled in.
 * A knockout needs a winner; a group match may be a draw.
 * Returns { sets, winner: "A" | "B" | null, homePlayerGoals?, awayPlayerGoals? } or { error }.
 */
export const finishedScore = (scoring, input) => {
    if (scoring.kind === "chess") {
        const w = String(input?.winner || "").toUpperCase();
        if (w === "DRAW" && scoring.allowDraw) return { sets: [{ player1: 0, player2: 0 }], winner: null };
        if (w !== "A" && w !== "B") return { error: scoring.allowDraw ? "Choose who won, or Draw." : "Choose who won." };
        return { sets: [w === "A" ? { player1: 1, player2: 0 } : { player1: 0, player2: 1 }], winner: w };
    }
    if (!scoring.configured) return { error: "The organiser has not set the number of sets for this round yet." };
    const raw = Array.isArray(input?.sets) ? input.sets : [];
    const everySet = scoring.winnerMode !== "match_based";
    const setsToWin = Math.ceil(scoring.selectedSets / 2);
    const sets = [];
    const totals = { home: {}, away: {} };
    let winsA = 0, winsB = 0, pointsA = 0, pointsB = 0;
    for (let i = 0; i < scoring.selectedSets; i++) {
        const a = toInt(raw[i]?.player1), b = toInt(raw[i]?.player2);
        if (a === null && b === null) {
            if (everySet) return { error: `Enter the score of every set (${scoring.selectedSets} sets).` };
            break;
        }
        if (a === null || b === null || Number.isNaN(a) || Number.isNaN(b) || a < 0 || b < 0 || a > MAX_SCORE || b > MAX_SCORE) {
            return { error: `Set ${i + 1}: enter a whole number for both sides.` };
        }
        const entry = { player1: a, player2: b };
        if (scoring.goals) {
            const { label } = scoring.goals;
            for (const [side, field, total, members] of [
                ["home", "homePlayerGoals", a, scoring.goals.a], ["away", "awayPlayerGoals", b, scoring.goals.b],
            ]) {
                if (!members.length) continue; // a side with no team list: nothing to share out
                const map = goalMap(raw[i]?.[field], members);
                const given = map ? Object.values(map).reduce((x, y) => x + y, 0) : -1;
                if (given !== total) {
                    return { error: `${scoring.selectedSets > 1 ? `Set ${i + 1}: ` : ""}the players' ${label} must add up to the team score (${total}).` };
                }
                if (Object.keys(map).length) entry[field] = map;
                for (const [name, n] of Object.entries(map)) totals[side][name] = (totals[side][name] || 0) + n;
            }
        }
        sets.push(entry);
        pointsA += a; pointsB += b;
        if (a > b) winsA++; else if (b > a) winsB++;
        if (!everySet && (winsA >= setsToWin || winsB >= setsToWin)) break;
    }
    if (sets.length === 0) return { error: "Enter the score of the first set." };

    const lead = winsA > winsB ? "A" : winsB > winsA ? "B" : null;
    let winner;
    if (scoring.winnerMode === "score_based") {
        winner = pointsA !== pointsB ? (pointsA > pointsB ? "A" : "B") : lead;
        if (!winner && !scoring.allowDraw) return { error: "Total points and sets won are level. A knockout match needs a winner." };
    } else if (winsA >= setsToWin) winner = "A";
    else if (winsB >= setsToWin) winner = "B";
    else if (scoring.winnerMode === "match_based" && sets.length < scoring.selectedSets) {
        return { error: `One side must win ${setsToWin} set${setsToWin > 1 ? "s" : ""}.` };
    } else {
        winner = lead;
        if (!winner && !scoring.allowDraw) return { error: "Sets won are level. A knockout match needs a winner." };
    }
    const list = (map) => Object.entries(map).map(([playerName, goals]) => ({ playerName, goals }));
    return {
        sets, winner,
        ...(Object.keys(totals.home).length ? { homePlayerGoals: list(totals.home) } : {}),
        ...(Object.keys(totals.away).length ? { awayPlayerGoals: list(totals.away) } : {}),
    };
};

/** The score as it is stored on the match. */
export const scoreOf = (finished) => ({
    sets: finished.sets,
    ...(finished.homePlayerGoals ? { homePlayerGoals: finished.homePlayerGoals } : {}),
    ...(finished.awayPlayerGoals ? { awayPlayerGoals: finished.awayPlayerGoals } : {}),
});

/** A draft as typed: kept loosely (empty boxes allowed), never trusted as a result. */
export const cleanDraft = (scoring, input) => {
    if (scoring.kind === "chess") {
        const w = String(input?.winner || "").toUpperCase();
        return { winner: w === "A" || w === "B" || (w === "DRAW" && scoring.allowDraw) ? w : null };
    }
    const raw = Array.isArray(input?.sets) ? input.sets.slice(0, MAX_SETS) : [];
    const sets = raw.map((s) => {
        const clip = (v) => {
            const n = toInt(v);
            return n === null || Number.isNaN(n) || n < 0 ? null : Math.min(n, MAX_SCORE);
        };
        const goals = (value, members) => Object.fromEntries(
            Object.entries(value && typeof value === "object" ? value : {})
                .filter(([name]) => members.includes(name))
                .map(([name, n]) => [name, clip(n)])
                .filter(([, n]) => n));
        return {
            player1: clip(s?.player1), player2: clip(s?.player2),
            ...(scoring.goals ? { homePlayerGoals: goals(s?.homePlayerGoals, scoring.goals.a), awayPlayerGoals: goals(s?.awayPlayerGoals, scoring.goals.b) } : {}),
        };
    });
    return { sets };
};

/** "21-15, 18-21, 21-19" or "1-0". */
export const scoreText = (score) => {
    const sets = Array.isArray(score?.sets) ? score.sets : [];
    return sets.filter((s) => s && (s.player1 !== null || s.player2 !== null)).map((s) => `${s.player1 ?? "-"}-${s.player2 ?? "-"}`).join(", ");
};

// ─── Is the umpire playing in this match? ────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A player is a user id (uuid) or a player code ("P100436").
const CODE = /^P\d{3,}$/i;
const idsIn = (value, out = new Set(), depth = 0) => {
    if (!value || depth > 6) return out;
    if (Array.isArray(value)) { value.forEach((v) => idsIn(v, out, depth + 1)); return out; }
    if (typeof value !== "object") {
        const v = String(value);
        if (UUID.test(v) || CODE.test(v)) out.add(v);
        return out;
    }
    for (const key of ["id", "player_id", "playerId", "userId", "user_id", "captain_id"]) {
        const v = value[key];
        if (typeof v === "string" && (UUID.test(v) || CODE.test(v))) out.add(v);
    }
    for (const key of ["members", "players", "player1", "player2", "partners", "playerIds"]) if (value[key]) idsIn(value[key], out, depth + 1);
    return out;
};
const digits = (m) => String(m || "").replace(/\D/g, "").slice(-10);

/**
 * True when any value saved on an entrant is this mobile number, however it was typed
 * ("98765 43210", "+91 98765-43210", "098765 43210"). A value counts only when the WHOLE value
 * is a phone number, so ten digits inside a longer id or timestamp never match by accident.
 */
const holdsMobile = (value, mine, depth = 0) => {
    if (value == null || depth > 8) return false;
    if (Array.isArray(value)) return value.some((v) => holdsMobile(v, mine, depth + 1));
    if (typeof value === "object") return Object.values(value).some((v) => holdsMobile(v, mine, depth + 1));
    const text = String(value).trim();
    if (!/^[\d\s+()-]+$/.test(text)) return false;
    return cleanMobileDigits(text) === mine;
};

/**
 * True when someone playing uses the umpire's mobile number. `extra` is any
 * further list of entrants to look through (doubles pairs saved in the league).
 */
export const umpirePlaysIn = async (sides, umpireMobile, extra = []) => {
    const players = [sides.a, sides.b];
    const sideIds = new Set(players.map(entrantId));
    return playsIn([...players, ...extra.filter((t) => sideIds.has(entrantId(t)))], umpireMobile);
};

/** The same for any list of entrants (a heat). */
export const playsIn = async (entrants, umpireMobile) => {
    const mine = cleanMobileDigits(umpireMobile);
    if (!mine) return false;
    if (holdsMobile(entrants, mine)) return true;
    const ids = [...idsIn(entrants)];
    const uuids = ids.filter((id) => UUID.test(id));
    const codes = ids.filter((id) => CODE.test(id));
    const [users, byCode, teams] = await Promise.all([
        uuids.length ? read(supabaseAdmin.from("users").select("id, mobile").in("id", uuids)) : [],
        codes.length ? read(supabaseAdmin.from("users").select("id, mobile").in("player_id", codes)) : [],
        uuids.length ? read(supabaseAdmin.from("player_teams").select("id, captain_id, captain_mobile, members").in("id", uuids)) : [],
    ]);
    if ([...(users || []), ...(byCode || [])].some((u) => cleanMobileDigits(u.mobile) === mine)) return true;
    for (const team of teams || []) {
        if (cleanMobileDigits(team.captain_mobile) === mine) return true;
        let members = team.members;
        if (typeof members === "string") { try { members = JSON.parse(members); } catch { members = []; } }
        if ((Array.isArray(members) ? members : []).some((m) => cleanMobileDigits(m?.mobile || m?.guest_mobile) === mine)) return true;
        const memberIds = [...idsIn({ members, captain_id: team.captain_id })].filter((id) => UUID.test(id));
        if (memberIds.length) {
            const people = await read(supabaseAdmin.from("users").select("mobile").in("id", memberIds));
            if ((people || []).some((u) => cleanMobileDigits(u.mobile) === mine)) return true;
        }
    }
    return false;
};

const OWN_CHUNK = 40;

/**
 * Marks the views (matches or heats) the umpire plays in, for a whole list: one
 * look-up for everybody, and one by one only when they are among them.
 * items: [{ view, entrants }]
 */
export const flagOwn = async (items, umpireMobile) => {
    const open = items.filter((i) => i.view.status !== "done" && i.entrants.length);
    for (let at = 0; at < open.length; at += OWN_CHUNK) {
        const part = open.slice(at, at + OWN_CHUNK);
        if (!(await playsIn(part.flatMap((i) => i.entrants), umpireMobile))) continue;
        await Promise.all(part.map(async (i) => { i.view.ownMatch = await playsIn(i.entrants, umpireMobile); }));
    }
};

// ─── Running the admin's Save & lock and walkover handlers ───────────────────

/** Runs an Express handler in-process and returns what it would have sent. */
export const runHandler = (handler, { params = {}, body = {}, user = null } = {}) =>
    new Promise((resolve, reject) => {
        let statusCode = 200;
        const res = {
            headersSent: false,
            status(code) { statusCode = code; return res; },
            json(payload) { res.headersSent = true; resolve({ status: statusCode, body: payload }); return res; },
            send(payload) { res.headersSent = true; resolve({ status: statusCode, body: payload }); return res; },
        };
        Promise.resolve(handler({ params, body, query: {}, headers: {}, user }, res)).catch(reject);
    });

/** The request the admin screen sends to Save & lock one knockout match. */
export const finalizeRequest = (ctx, scoring, score) => ({
    params: { eventId: String(ctx.row.event_id) },
    body: {
        eventId: String(ctx.row.event_id),
        roundName: ctx.row.round_name,
        winnerMode: scoring.winnerMode,
        setsPerMatch: scoring.selectedSets,
        // The bracket's own key, so old label-keyed brackets are found too.
        categoryId: String(ctx.row.category_id),
        ...(ctx.bracket?.category ? { categoryName: String(ctx.bracket.category) } : {}),
        matches: [{ matchId: ctx.row.id, score }],
    },
});

/** The request the admin's League screen sends to finish one group match. */
/**
 * The same result the way the Pool tab stores it: each side's total, and who
 * scored as { name: n }. A side with no team list is its own scorer there.
 */
const poolScore = (ctx, score) => {
    const sides = sidesOf(ctx);
    const totals = [0, 0], goals = [{}, {}];
    for (const set of score.sets || []) {
        [set.player1, set.player2].forEach((n, i) => { totals[i] += Number(n) || 0; });
    }
    [["homePlayerGoals", sides.a], ["awayPlayerGoals", sides.b]].forEach(([field, side], i) => {
        for (const entry of score[field] || []) goals[i][entry.playerName] = entry.goals;
        const roster = poolRoster(ctx, side);
        for (const name of roster) goals[i][name] = goals[i][name] || 0;
        if (!roster.length) goals[i][sideName(side)] = totals[i];
    });
    return {
        sets: score.sets, player1: totals[0], player2: totals[1],
        homePlayerGoals: goals[0], awayPlayerGoals: goals[1], playerGoals: { home: goals[0], away: goals[1] },
    };
};

export const groupRequest = (ctx, scoring, score) => ({
    params: { matchId: ctx.row.id },
    body: {
        score: { ...(isPoolGroup(ctx) && scoring.kind !== "chess" ? poolScore(ctx, score) : score), winnerMode: scoring.winnerMode },
        status: "COMPLETED",
        winnerMode: scoring.winnerMode,
        setsPerMatch: scoring.selectedSets,
    },
});

// ─── History ────────────────────────────────────────────────────────────────

export const logScore = async ({ row, action, by, before = null, after = null, reason = null }) => {
    const { error } = await supabaseAdmin.from("match_score_log").insert({
        match_id: row.id,
        event_id: String(row.event_id),
        action,
        by_role: by.role,
        by_id: by.id || null,
        by_name: by.name || null,
        before,
        after,
        reason,
        // The same clock as umpire_submitted_at, which it is compared with.
        created_at: new Date().toISOString(),
    });
    // The result is already saved; a lost history line must not undo it.
    if (error) console.error("MATCH SCORE LOG ERROR:", error.message || error);
};

export const resultOf = (row) => (row ? { status: row.status, winner: row.winner ?? null, score: row.score ?? null } : null);

// ─── Resetting scores ────────────────────────────────────────────────────────

/**
 * The admin reset these matches' scores: what an umpire had typed or submitted
 * goes too, and an umpire's open screen is out of date. The umpire and court stay.
 */
export const clearUmpireMarks = async (matchIds) => {
    for (let i = 0; i < matchIds.length; i += 100) {
        const { error } = await supabaseAdmin.from("matches")
            .update({ umpire_draft: null, umpire_draft_at: null, umpire_submitted_at: null, updated_at: new Date().toISOString() })
            .in("id", matchIds.slice(i, i + 100));
        if (error) {
            // Before the umpire migration these columns do not exist: nothing to clear.
            if (!["42703", "PGRST204"].includes(error.code)) console.error("UMPIRE CLEAR MARKS ERROR:", error.message || error);
            return;
        }
    }
};

// ─── Redoing a draw keeps the umpires and courts ─────────────────────────────

/**
 * "Start Rounds" clears a bracket's match rows before the draw is rebuilt. Before it does,
 * remember which umpire and court each match had, by round and position, so
 * restoreAssignments can give them back when the matches are generated again.
 * Never fails the caller: without this the draw simply starts with no umpires, as before.
 */
export const saveAssignments = async (bracketId, eventId) => {
    try {
        const { data, error } = await supabaseAdmin.from("matches")
            .select("round_name, match_index, umpire_id, court").eq("bracket_id", bracketId);
        if (error) return;
        const assignments = (data || []).filter((r) => r.umpire_id || r.court)
            .map((r) => ({ round: r.round_name, index: r.match_index, umpireId: r.umpire_id || null, court: r.court || null }));
        if (!assignments.length) return;
        await supabaseAdmin.from("match_score_log").insert({
            match_id: bracketId, event_id: String(eventId), action: "redraw_assignments", by_role: "system",
            after: { assignments },
        });
    } catch (err) {
        console.error("UMPIRE SAVE ASSIGNMENTS ERROR:", err?.message || err);
    }
};

/**
 * Gives the remembered umpire and court back to freshly generated match rows
 * (`rows`: id, round_name, match_index, status, umpire_id, court). Only an umpire still on
 * the event's list and still active is restored, and only to a match with no umpire yet that
 * is not finished. Used once: the memory is cleared afterwards. Never fails the caller.
 */
export const restoreAssignments = async (bracketId, eventId, rows) => {
    try {
        const { data: saved } = await supabaseAdmin.from("match_score_log").select("id, after")
            .eq("match_id", bracketId).eq("action", "redraw_assignments").order("created_at", { ascending: false }).limit(1);
        const memory = saved?.[0];
        const assignments = memory?.after?.assignments;
        if (!Array.isArray(assignments) || !assignments.length) return;

        const { data: panel } = await supabaseAdmin.from("event_umpires").select("umpire_id").eq("event_id", eventId);
        const onPanel = new Set((panel || []).map((p) => String(p.umpire_id)));
        const ids = [...onPanel];
        const { data: umpires } = ids.length ? await supabaseAdmin.from("umpires").select("id, active").in("id", ids) : { data: [] };
        const usable = new Set((umpires || []).filter((u) => u.active).map((u) => String(u.id)));

        const wanted = new Map(assignments.map((a) => [`${a.round}|${a.index}`, a]));
        let restored = 0;
        for (const row of rows || []) {
            const a = wanted.get(`${row.round_name}|${row.match_index}`);
            if (!a || row.status === "COMPLETED" || row.status === "BYE" || row.umpire_id) continue;
            const updates = {};
            if (a.umpireId && usable.has(String(a.umpireId))) updates.umpire_id = a.umpireId;
            if (a.court && !row.court) updates.court = a.court;
            if (!Object.keys(updates).length) continue;
            const { error } = await supabaseAdmin.from("matches").update(updates).eq("id", row.id);
            if (!error) {
                restored++;
                wanted.delete(`${row.round_name}|${row.match_index}`);
            }
        }
        // Keep what was not used yet (later rounds are generated later); drop the memory when nothing is left.
        if (wanted.size === 0 || restored > 0) {
            if (wanted.size === 0) await supabaseAdmin.from("match_score_log").delete().eq("id", memory.id);
            else await supabaseAdmin.from("match_score_log").update({ after: { assignments: [...wanted.values()] } }).eq("id", memory.id);
        }
    } catch (err) {
        console.error("UMPIRE RESTORE ASSIGNMENTS ERROR:", err?.message || err);
    }
};

/** Played, being played, or with a score typed. A walkover the draw gave by itself is not a start. */
export const hasStarted = (row) => {
    if (row.status === "COMPLETED") return !row.score?.outcome?.auto;
    if (row.status === "LIVE") return true;
    const draft = row.umpire_draft;
    return Boolean(draft?.winner) || (draft?.sets || []).some((s) => [s?.player1, s?.player2].some((v) => v !== null && v !== undefined && v !== ""));
};
