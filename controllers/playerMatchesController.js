// GET /api/player/my-matches
//
// Every match the signed-in player is in, across their events: live now,
// coming up, finished, plus one "where I stand" line per category and a ready
// link to the page that shows it. A fresh read each time (the dashboard
// payload is cached for minutes, which is too slow for a live score).
//
// Only what the public already sees is returned: a knockout draw must be
// published, and a league/pool category must be published, exactly as on the
// public scoreboard. See utils/playerMatches.js for the matching rules.
import { supabaseAdmin } from "../config/supabaseClient.js";
import { cacheGet, cacheSet } from "../config/redisClient.js";
import { withoutOutcomeNotes } from "../utils/matchOutcome.js";
import { INACTIVE_STATUS_FILTER } from "../utils/registrationRules.js";
import { matchesCacheKey } from "../utils/matchesCache.js";
import { baseCategoryId, buildAliases, buildEntries, sortEntries } from "../utils/playerMatches.js";

const MAX_EVENTS = 30;
const MAX_ENTRIES = 80;
// Short, so a score is never old by more than a moment; the key sits under
// matches:<event>:* so every match write that purges that family clears it too.
const SLICE_TTL_SECONDS = 15;
const PAGE = 1000;

const str = (v) => (v == null ? "" : String(v).trim());

/** All rows of a query, a page at a time (PostgREST caps one response). */
const readAll = async (build) => {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await build().range(from, from + PAGE - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < PAGE) return rows;
    }
};

/** Teams the player is in: as captain, or listed in `members` by id, player code or mobile. */
const loadTeamIds = async (user) => {
    const asMember = (probe) => supabaseAdmin.from("player_teams").select("id").contains("members", JSON.stringify([probe]));
    const queries = [
        supabaseAdmin.from("player_teams").select("id").eq("captain_id", user.id),
        asMember({ id: user.id }),
    ];
    if (user.player_id) queries.push(asMember({ player_id: user.player_id }));
    if (user.mobile) queries.push(asMember({ mobile: user.mobile }));
    const results = await Promise.all(queries);
    const ids = new Set();
    for (const { data, error } of results) {
        if (error) throw error;
        (data || []).forEach((t) => ids.add(t.id));
    }
    return [...ids];
};

/**
 * The published slice of one event: its brackets and the matches the public can see.
 * Shared by every player of the event, so it is cached briefly.
 */
const loadEventSlice = async (eventId) => {
    const cacheKey = matchesCacheKey(eventId, "player-slice");
    const cached = await cacheGet(cacheKey);
    if (cached) return cached;

    const brackets = await readAll(() =>
        supabaseAdmin.from("event_brackets").select("id, category, category_id, published").eq("event_id", eventId).eq("published", true).order("id")
    );
    if (brackets.length === 0) {
        const empty = { brackets: [], matches: [], leagues: [], liveHeats: [] };
        void cacheSet(cacheKey, empty, SLICE_TTL_SECONDS);
        return empty;
    }
    const publishedIds = new Set(brackets.map((b) => b.id));
    // The public league path asks "is this category (or its base) published?".
    const publishedKeys = new Set();
    for (const b of brackets) {
        if (b.category_id) publishedKeys.add(str(b.category_id));
        if (b.category) publishedKeys.add(str(b.category));
    }

    const rows = await readAll(() =>
        supabaseAdmin
            .from("matches")
            .select("id, event_id, bracket_id, category_id, round_name, match_index, bracket_match_id, player_a, player_b, score, status, winner, updated_at, umpire_id, umpire_draft")
            .eq("event_id", eventId)
            .order("id")
    );
    const visible = rows.filter((m) => {
        if (str(m.round_name).toUpperCase() === "LEAGUE") {
            const id = str(m.category_id);
            return publishedKeys.has(id) || publishedKeys.has(baseCategoryId(id));
        }
        return publishedIds.has(m.bracket_id);
    });
    // Heat rounds live in the league rows, not in `matches`. Same publication rule as a league.
    const leagueRows = await readAll(() =>
        supabaseAdmin.from("leagues").select("category_id, category_label, participants, rules").eq("event_id", eventId).order("category_id")
    );
    const leagues = leagueRows.filter((l) => {
        if (l?.rules?.format !== "HEAT") return false;
        const id = str(l.category_id);
        return publishedKeys.has(id) || publishedKeys.has(baseCategoryId(id));
    });
    // Heats an umpire is timing right now: typed times not yet submitted. A missing table (before its migration) means none.
    let liveHeats = [];
    if (leagues.length > 0) {
        const { data: timing, error: timingError } = await supabaseAdmin.from("heat_umpires").select("category_key, heat_id, draft, submitted_at").eq("event_id", eventId);
        if (timingError && !["42P01", "PGRST205"].includes(timingError.code)) throw timingError;
        liveHeats = (timing || []).filter((r) => r.draft && !r.submitted_at).map((r) => `${str(r.category_key)}|${str(r.heat_id)}`);
    }
    const slice = { brackets, matches: withoutOutcomeNotes(visible), leagues, liveHeats };
    void cacheSet(cacheKey, slice, SLICE_TTL_SECONDS);
    return slice;
};

/**
 * Every event the player is in (most recently entered first, up to maxEvents),
 * each with that player's entries built from the event's published matches.
 * Returns null when the player does not exist. Events with nothing published
 * are left out. Shared by My Matches and My History.
 */
export const loadPlayerEntries = async (userId, maxEvents, { batch = maxEvents } = {}) => {
    const { data: user, error: userError } = await supabaseAdmin.from("users").select("id, player_id, mobile").eq("id", userId).maybeSingle();
    if (userError) throw userError;
    if (!user) return null;

    const teamIds = await loadTeamIds(user);
    let query = supabaseAdmin
        .from("event_registrations")
        .select("id, registration_no, player_id, team_id, event_id, categories, status, created_at, events ( id, public_id, name, sport, sports, categories, start_date, end_date )")
        .not("status", "in", INACTIVE_STATUS_FILTER)
        .order("created_at", { ascending: false });
    query = teamIds.length > 0
        ? query.or(`player_id.eq.${userId},team_id.in.(${teamIds.join(",")})`)
        : query.eq("player_id", userId);
    const { data: registrations, error: regError } = await query;
    if (regError) throw regError;

    // One event at a time, most recently entered first.
    const byEvent = new Map();
    for (const reg of registrations || []) {
        const event = Array.isArray(reg.events) ? reg.events[0] : reg.events;
        if (!event) continue;
        if (!byEvent.has(event.id)) byEvent.set(event.id, { event, regs: [] });
        byEvent.get(event.id).regs.push(reg);
    }
    const chosen = [...byEvent.values()].slice(0, maxEvents);

    const slices = [];
    for (let i = 0; i < chosen.length; i += batch) {
        slices.push(...(await Promise.all(chosen.slice(i, i + batch).map(({ event }) => loadEventSlice(event.id)))));
    }

    const events = [];
    chosen.forEach(({ event, regs }, i) => {
        const { brackets, matches, leagues, liveHeats } = slices[i];
        if (matches.length === 0 && leagues.length === 0) return;
        const aliases = buildAliases({ userId, playerCode: user.player_id, registrations: regs });
        events.push({ event, entries: buildEntries({ event, brackets, matches, leagues, liveHeats: new Set(liveHeats), aliases }) });
    });
    return { user, events };
};

export const getMyMatches = async (req, res) => {
    try {
        const loaded = await loadPlayerEntries(req.user.id, MAX_EVENTS);
        if (!loaded) return res.status(404).json({ success: false, message: "Player not found" });

        const all = loaded.events.flatMap((e) => e.entries);
        const sorted = sortEntries(all);
        const counts = { live: 0, upcoming: 0, finished: 0 };
        for (const e of sorted) counts[e.status.group] += 1;

        res.set("Cache-Control", "no-store");
        return res.json({
            success: true,
            generatedAt: new Date().toISOString(),
            counts,
            entries: sorted.slice(0, MAX_ENTRIES),
        });
    } catch (err) {
        console.error("[my-matches] failed:", err?.message || err);
        return res.status(500).json({ success: false, message: "Could not load your matches" });
    }
};
