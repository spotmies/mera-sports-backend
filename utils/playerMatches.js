// Pure rules for "My Matches": which matches belong to one player, what state
// they are in, and how they read from that player's side. No database access
// here, so every rule can be tested on its own (see refactor-safety).
//
// A player reaches a match slot under several ids (user id, player code, the
// team id of a doubles or team entry, a registration id), and admin-made
// doubles pairs ("pair_...") and teams list their people in `members`. A match
// is the player's when ANY of their ids is the slot's id or one of its members.
import { parseTime } from "./heatTime.js";

const key = (v) => (v == null ? "" : String(v).trim());
const BASE_CATEGORY = /_(?:HR|R)\d+$/i;

/** The category id a match row belongs to, without the round suffix ("<id>_R2" -> "<id>"). */
export const baseCategoryId = (value) => key(value).replace(BASE_CATEGORY, "");

/** League round of a round-scoped category id ("<id>_R2" -> 2); 1 for the base. */
export const leagueRoundOf = (value) => {
    const m = key(value).match(/_R(\d+)$/i);
    return m ? Number(m[1]) : 1;
};

/** Heat round of a heat category id ("<id>_HR3" -> 3); 1 for the base. */
export const heatRoundOf = (value) => {
    const m = key(value).match(/_HR(\d+)$/i);
    return m ? Number(m[1]) : 1;
};

const slotIds = (slot) => {
    const out = [];
    if (!slot || typeof slot !== "object") return out;
    for (const k of ["id", "playerId", "player_id", "userId", "user_id"]) if (slot[k]) out.push(key(slot[k]));
    return out;
};

/** The ids this player is known by in one event. */
export const buildAliases = ({ userId, playerCode, registrations = [] }) => {
    const aliases = new Set([key(userId), key(playerCode)].filter(Boolean));
    for (const reg of registrations) {
        // A team entry is addressed by its team id, whoever the captain is.
        if (reg.team_id) aliases.add(key(reg.team_id));
        // Row ids and numbers are the player's own only on their own rows: a coach
        // or captain entry shares them with other people.
        if (key(reg.player_id) === key(userId) && !reg.team_id) {
            aliases.add(key(reg.id));
            if (reg.registration_no) aliases.add(key(reg.registration_no));
        }
    }
    aliases.delete("");
    return aliases;
};

/** True when the slot (or one of its members) is one of the aliases. */
export const slotIsMine = (slot, aliases) => {
    if (!slot || typeof slot !== "object") return false;
    if (slotIds(slot).some((id) => aliases.has(id))) return true;
    const members = Array.isArray(slot.members) ? slot.members : [];
    return members.some((m) => slotIds(m).some((id) => aliases.has(id)));
};

/** "a" | "b" | null: which side of the match is the player. */
export const mySideOf = (match, aliases) => {
    if (slotIsMine(match?.player_a, aliases)) return "a";
    if (slotIsMine(match?.player_b, aliases)) return "b";
    return null;
};

const isByeSlot = (slot) =>
    !slot || (typeof slot === "object" && (key(slot.id).toLowerCase() === "bye" || key(slot.name).toUpperCase() === "BYE"));

// ─── Rounds ──────────────────────────────────────────────────────────────────

/** Smaller = later in the draw. Final 2, Semifinal 4, Quarterfinal 8, "Round of 16" 16 ... */
export const roundSize = (name) => {
    const n = key(name).toLowerCase();
    const of = n.match(/round of (\d+)/);
    if (of) return Number(of[1]);
    if (/^final$/.test(n)) return 2;
    if (/semi/.test(n)) return 4;
    if (/quarter/.test(n)) return 8;
    if (/third|3rd|bronze/.test(n)) return 3;
    const plain = n.match(/round (\d+)/);
    return plain ? 1000 - Number(plain[1]) : 999;
};

const prettyRound = (name) => {
    const n = key(name);
    if (/^quarterfinal$/i.test(n)) return "Quarter Final";
    if (/^semifinal$/i.test(n)) return "Semi Final";
    return n || "Match";
};

const roundLabelOfSize = (n) => (n === 2 ? "Final" : n === 4 ? "Semi Final" : n === 8 ? "Quarter Final" : `Round of ${n}`);

/** The level of one match: "Quarter Final", "Group B", "League · Round 2". */
export const levelOf = (match) => {
    if (key(match.round_name).toUpperCase() !== "LEAGUE") return prettyRound(match.round_name);
    const round = leagueRoundOf(match.category_id);
    const group = key(match.player_a?.group || match.player_b?.group);
    if (group) return round > 1 ? `Group ${group} · Round ${round}` : `Group ${group}`;
    return round > 1 ? `League · Round ${round}` : "League";
};

// ─── State, result, score ────────────────────────────────────────────────────

/** "LIVE" | "UPCOMING" | "COMPLETED" | null (bye / not a real match yet). */
export const stateOf = (match) => {
    if (match.status === "BYE") return null;
    if (isByeSlot(match.player_a) && isByeSlot(match.player_b)) return null;
    if (match.status === "COMPLETED") return "COMPLETED";
    return match.in_progress ? "LIVE" : "UPCOMING";
};

const OUTCOME_WORD = { WALKOVER: "Walkover", RETIRED: "Retired", DISQUALIFIED: "Disqualified" };

/** WON | LOST | DRAW | null for a finished match, from the player's side. */
export const resultOf = (match, mySide, aliases) => {
    if (match.status !== "COMPLETED") return null;
    const win = key(match.winner);
    if (win) {
        // The winner is one slot's id; compare it with both slots to be exact.
        const aWon = slotIds(match.player_a).includes(win);
        const bWon = slotIds(match.player_b).includes(win);
        if (aWon || bWon) return (aWon && mySide === "a") || (bWon && mySide === "b") ? "WON" : "LOST";
        return aliases.has(win) ? "WON" : "LOST";
    }
    // A result without a winner: a draw in a league, or both absent.
    const sets = Array.isArray(match.score?.sets) ? match.score.sets : [];
    return sets.length > 0 ? "DRAW" : null;
};

/** The score from the player's side: "21-15, 18-21, 21-19". Walkovers read as words. */
export const scoreFor = (match, mySide) => {
    const outcome = match.score?.outcome;
    if (outcome?.type) return OUTCOME_WORD[outcome.type] || "Result recorded";
    const sets = Array.isArray(match.score?.sets) ? match.score.sets : [];
    const played = sets.filter((s) => s && ((s.player1 !== null && s.player1 !== undefined) || (s.player2 !== null && s.player2 !== undefined)));
    if (played.length === 0) return "";
    return played
        .map((s) => (mySide === "b" ? `${s.player2 ?? "-"}-${s.player1 ?? "-"}` : `${s.player1 ?? "-"}-${s.player2 ?? "-"}`))
        .join(", ");
};

/** Sets won on each side, from the player's side (null when no set was played). */
export const setsWon = (match, mySide) => {
    const sets = Array.isArray(match.score?.sets) ? match.score.sets : [];
    let me = 0;
    let them = 0;
    let any = false;
    for (const s of sets) {
        const a = Number(s?.player1);
        const b = Number(s?.player2);
        if (!Number.isFinite(a) || !Number.isFinite(b) || (a === 0 && b === 0)) continue;
        any = true;
        const mine = mySide === "b" ? b : a;
        const theirs = mySide === "b" ? a : b;
        if (mine > theirs) me += 1;
        else if (theirs > mine) them += 1;
    }
    return any ? { me, them } : null;
};

const sideView = (slot) => {
    if (isByeSlot(slot)) return null;
    const members = Array.isArray(slot.members) ? slot.members.map((m) => key(m?.name)).filter(Boolean) : [];
    return { name: key(slot.name) || "Player", members, teamName: key(slot.teamName) || null };
};

// ─── Team ties ───────────────────────────────────────────────────────────────
// A team tie is several matches (one per slot) that share a `teamMatchupId`
// inside one category and round. The tie score is how many of them each team won.

const tieIdOf = (match) => key(match.player_a?.teamMatchupId || match.player_b?.teamMatchupId);
// Groups can reuse a matchup id, so the two teams are part of the key.
const tieKey = (m) => `${key(m.category_id)}|${key(m.round_name)}|${tieIdOf(m)}|${[key(m.player_a?.teamId), key(m.player_b?.teamId)].sort().join("+")}`;

/** Every tie of an event, keyed so a match can find its own. */
export const buildTies = (matches) => {
    const ties = new Map();
    for (const m of matches) {
        if (!tieIdOf(m) || m.status === "BYE") continue;
        const k = tieKey(m);
        if (!ties.has(k)) ties.set(k, { teams: new Map(), total: 0, played: 0 });
        const tie = ties.get(k);
        tie.total += 1;
        if (m.status === "COMPLETED") tie.played += 1;
        for (const s of [m.player_a, m.player_b]) {
            const id = key(s?.teamId);
            if (id && !tie.teams.has(id)) tie.teams.set(id, { id, name: key(s.teamName) || "Team", wins: 0 });
        }
        const win = key(m.winner);
        if (m.status === "COMPLETED" && win) {
            const side = slotIds(m.player_a).includes(win) ? m.player_a : slotIds(m.player_b).includes(win) ? m.player_b : null;
            const team = tie.teams.get(key(side?.teamId));
            if (team) team.wins += 1;
        }
    }
    return ties;
};

/** The tie this match belongs to, from the player's team's side; null for a match that is not part of a tie. */
export const tieOf = (match, mySide, ties) => {
    if (!tieIdOf(match)) return null;
    const tie = ties.get(tieKey(match));
    const mySlot = mySide === "a" ? match.player_a : match.player_b;
    const mine = tie?.teams.get(key(mySlot?.teamId));
    if (!tie || !mine) return null;
    const other = [...tie.teams.values()].find((t) => t.id !== mine.id);
    return {
        myTeam: mine.name,
        opponentTeam: other?.name || null,
        myWins: mine.wins,
        theirWins: other?.wins ?? 0,
        played: tie.played,
        total: tie.total,
        finished: tie.played === tie.total,
        matchNumber: mySlot?.matchNumber ?? null,
    };
};

/** One match as the player's page shows it. */
export const matchView = (match, mySide, aliases, ties = new Map()) => {
    const state = stateOf(match);
    if (!state) return null;
    const me = mySide === "a" ? match.player_a : match.player_b;
    const them = mySide === "a" ? match.player_b : match.player_a;
    return {
        id: match.id,
        state,
        level: levelOf(match),
        roundName: key(match.round_name),
        isLeague: key(match.round_name).toUpperCase() === "LEAGUE",
        leagueRound: key(match.round_name).toUpperCase() === "LEAGUE" ? leagueRoundOf(match.category_id) : null,
        me: sideView(me),
        opponent: sideView(them),
        result: resultOf(match, mySide, aliases),
        score: scoreFor(match, mySide),
        sets: setsWon(match, mySide),
        tie: tieOf(match, mySide, ties),
        updatedAt: match.updated_at || null,
        matchIndex: match.match_index ?? 0,
    };
};

// ─── Heats ───────────────────────────────────────────────────────────────────

/** A heat time as people read it: "0:04.00", "1:05.67", "1:02:03.10". */
export const formatHeatTime = (time) => {
    const t = parseTime(time);
    if (!t) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return t.hh > 0 ? `${t.hh}:${pad(t.mm)}:${pad(t.ss)}.${pad(t.cs)}` : `${t.mm}:${pad(t.ss)}.${pad(t.cs)}`;
};

/**
 * The heats of one league row (one heat round) that the player races in.
 * `live` is the set of "<categoryKey>|<heatId>" with an umpire timing it now.
 */
export const heatViews = (league, aliases, live = new Set()) => {
    const rules = league?.rules;
    if (rules?.format !== "HEAT" || !Array.isArray(rules.heats)) return [];
    const players = new Map((league.participants || []).map((p) => [key(p?.id), p]));
    const round = heatRoundOf(league.category_id);
    const views = [];
    for (const heat of rules.heats) {
        const lanes = Array.isArray(heat?.lanes) ? heat.lanes : [];
        const mineLane = lanes.find((l) => slotIsMine(players.get(key(l.playerId)), aliases));
        if (!mineLane) continue;
        const done = heat.status === "COMPLETED" || rules.timesLocked === true;
        const mark = (l) => key(l.outcome) || (l.dnf ? "DNF" : "");
        const rows = [...lanes]
            .sort((a, b) => (done ? (Number(a.position) || 99) - (Number(b.position) || 99) : a.laneNumber - b.laneNumber))
            .map((l) => ({
                lane: Number(l.laneNumber) || null,
                name: key(players.get(key(l.playerId))?.name) || "Player",
                time: mark(l) ? "" : formatHeatTime(l.time),
                outcome: mark(l),
                position: done && !mark(l) && Number(l.position) > 0 ? Number(l.position) : null,
                mine: key(l.playerId) === key(mineLane.playerId),
            }));
        const mine = rows.find((r) => r.mine);
        views.push({
            id: `${key(league.category_id)}|${key(heat.id)}`,
            heatId: key(heat.id),
            state: done ? "COMPLETED" : live.has(`${key(league.category_id)}|${key(heat.id)}`) ? "LIVE" : "UPCOMING",
            name: key(heat.name) || `Heat ${heat.heatNumber}`,
            heatNumber: Number(heat.heatNumber) || 0,
            round,
            level: round > 1 ? `Round ${round} · ${key(heat.name) || `Heat ${heat.heatNumber}`}` : key(heat.name) || `Heat ${heat.heatNumber}`,
            me: { name: mine?.name || "You", lane: mine?.lane ?? null, time: mine?.time || "", outcome: mine?.outcome || "", position: mine?.position ?? null },
            lanes: rows,
        });
    }
    return views;
};

// ─── Entries: one card per category the player is in ────────────────────────

const ordinal = (n) => {
    const v = n % 100;
    if (v >= 11 && v <= 13) return `${n}th`;
    return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;
};

const categoryLabel = (cat) => {
    if (!cat) return "";
    const name = key(cat.category || cat.name || cat.rawName);
    const gender = key(cat.gender);
    const type = key(cat.matchType || cat.match_type);
    return [name, gender && `(${gender})`, type && `· ${type}`].filter(Boolean).join(" ");
};

const STAGE_TITLE = { KNOCKOUT: "Knockout", LEAGUE: "Group stage", HEATS: "Heats" };
const ORDER = { live: 0, upcoming: 1, finished: 2 };

/** The path through a knockout: Round of 16 > Quarter Final > Semi Final > Final, with how each went. */
const pathOf = (views) => {
    const sizes = views.map((v) => roundSize(v.roundName));
    const biggest = Math.max(...sizes);
    if (!Number.isFinite(biggest) || biggest < 2 || biggest > 512 || (biggest & (biggest - 1)) !== 0) return null;
    const steps = [];
    for (let n = biggest; n >= 2; n /= 2) {
        const v = views.find((x) => roundSize(x.roundName) === n);
        let state;
        if (v) state = v.state === "LIVE" ? "live" : v.state === "UPCOMING" ? "next" : v.result === "WON" ? "won" : v.result === "LOST" ? "lost" : "done";
        else state = sizes.some((s) => s < n) ? "bye" : "pending";
        steps.push({ label: roundLabelOfSize(n), state });
    }
    return steps;
};

const knockoutStatus = (views) => {
    const last = [...views].sort((a, b) => roundSize(a.roundName) - roundSize(b.roundName) || a.matchIndex - b.matchIndex)[0];
    const round = prettyRound(last.roundName);
    const final = roundSize(last.roundName) === 2;
    if (last.state === "LIVE") return { group: "live", tone: "live", label: `Playing ${round}` };
    if (last.state === "UPCOMING") return { group: "upcoming", tone: "next", label: `Next: ${round}` };
    if (last.result === "WON") return final ? { group: "finished", tone: "champion", label: "Champion" } : { group: "upcoming", tone: "won", label: `Won ${round}` };
    if (last.result === "LOST") return final ? { group: "finished", tone: "out", label: "Runner-up" } : { group: "finished", tone: "out", label: `Out in ${round}` };
    return { group: "finished", tone: "done", label: round };
};

const leagueStatus = (views) => {
    const done = views.filter((v) => v.state === "COMPLETED");
    const record = {
        played: done.length,
        won: done.filter((v) => v.result === "WON").length,
        lost: done.filter((v) => v.result === "LOST").length,
        drawn: done.filter((v) => v.result === "DRAW").length,
    };
    const live = views.filter((v) => v.state === "LIVE").length;
    const left = views.filter((v) => v.state === "UPCOMING").length;
    if (live) return { record, status: { group: "live", tone: "live", label: "Playing now" } };
    if (left) return { record, status: { group: "upcoming", tone: "next", label: `${left} ${left === 1 ? "match" : "matches"} to play` } };
    return { record, status: { group: "finished", tone: "done", label: "All matches played" } };
};

const heatStatus = (heats) => {
    const live = heats.find((h) => h.state === "LIVE");
    if (live) return { group: "live", tone: "live", label: `${live.name} is on` };
    const next = heats.find((h) => h.state === "UPCOMING");
    if (next) return { group: "upcoming", tone: "next", label: `Next: ${next.name}` };
    const last = [...heats].sort((a, b) => b.round - a.round || b.heatNumber - a.heatNumber)[0];
    const p = last.me.position;
    if (p) return { group: "finished", tone: p === 1 ? "champion" : "done", label: `${ordinal(p)} of ${last.lanes.length} in ${last.name}` };
    return { group: "finished", tone: "out", label: last.me.outcome ? `${last.name}: ${last.me.outcome}` : `${last.name} done` };
};

/**
 * Everything one event shows for the player, as cards: one per category and
 * stage (knockout / group stage / heats). Inputs are already limited to what is
 * published. `matches` are all visible match rows of the event (ties need the
 * other matches too), `leagues` the visible heat rounds.
 */
export const buildEntries = ({ event, brackets = [], matches = [], leagues = [], liveHeats = new Set(), aliases }) => {
    const publicId = key(event.public_id) || String(event.id);
    const categories = Array.isArray(event.categories) ? event.categories : [];
    const catById = new Map(categories.map((c) => [key(c.id), c]));
    const bracketById = new Map(brackets.map((b) => [b.id, b]));
    const sports = Array.isArray(event.sports) ? event.sports : [];
    const multiSport = sports.length > 1;
    const ties = buildTies(matches);

    const sportNameOf = (cat) => {
        if (key(cat?.sportName)) return key(cat.sportName);
        const entry = multiSport ? sports.find((x) => key(x?.key) === key(cat?.sportKey)) : null;
        const name = key(entry?.sport) || key(event.sport);
        return /^multi-?sport$/i.test(name) ? "" : name;
    };
    const entries = new Map();
    const entryFor = (baseId, stage, cat, drawKey) => {
        const k = `${baseId}|${stage}`;
        if (!entries.has(k)) {
            const sportKey = multiSport ? key(cat?.sportKey) : "";
            const sportPart = sportKey ? `sport=${encodeURIComponent(sportKey)}` : "";
            const link = stage === "KNOCKOUT"
                ? `/events/${publicId}/brackets/${encodeURIComponent(drawKey || baseId)}${sportPart ? `?${sportPart}` : ""}`
                : `/events/${publicId}/league?category=${encodeURIComponent(baseId)}${sportPart ? `&${sportPart}` : ""}`;
            entries.set(k, {
                key: `${event.id}:${k}`,
                event: { id: event.id, publicId, name: event.name },
                category: { id: baseId, label: categoryLabel(cat) || drawKey || baseId, sport: sportNameOf(cat) },
                stage,
                stageTitle: STAGE_TITLE[stage],
                link,
                views: [],
                heats: [],
            });
        }
        return entries.get(k);
    };

    for (const match of matches) {
        const side = mySideOf(match, aliases);
        if (!side) continue;
        const view = matchView(match, side, aliases, ties);
        if (!view) continue;
        const baseId = baseCategoryId(match.category_id);
        const cat = catById.get(baseId) || catById.get(key(match.category_id));
        const bracket = bracketById.get(match.bracket_id);
        entryFor(baseId, view.isLeague ? "LEAGUE" : "KNOCKOUT", cat, key(bracket?.category)).views.push(view);
    }
    for (const league of leagues) {
        const heats = heatViews(league, aliases, liveHeats);
        if (heats.length === 0) continue;
        const baseId = baseCategoryId(league.category_id);
        entryFor(baseId, "HEATS", catById.get(baseId), "").heats.push(...heats);
    }

    const out = [];
    for (const entry of entries.values()) {
        const { views, heats, ...rest } = entry;
        if (entry.stage === "HEATS") {
            const ordered = heats.sort((a, b) => a.round - b.round || a.heatNumber - b.heatNumber);
            out.push({ ...rest, status: heatStatus(ordered), record: null, path: null, matches: [], heats: ordered });
        } else if (entry.stage === "LEAGUE") {
            const ordered = views.sort((a, b) => (a.leagueRound - b.leagueRound) || a.matchIndex - b.matchIndex);
            const { record, status } = leagueStatus(ordered);
            out.push({ ...rest, status, record, path: null, matches: ordered, heats: [] });
        } else {
            const ordered = views.sort((a, b) => roundSize(b.roundName) - roundSize(a.roundName) || a.matchIndex - b.matchIndex);
            out.push({ ...rest, status: knockoutStatus(ordered), record: null, path: pathOf(ordered), matches: ordered, heats: [] });
        }
    }
    return out;
};

/** Live first, then what is coming, then what is over; within each, by event name. */
export const sortEntries = (entries) =>
    [...entries].sort((a, b) => ORDER[a.status.group] - ORDER[b.status.group] || String(a.event.name).localeCompare(String(b.event.name)) || String(a.category.label).localeCompare(String(b.category.label)));
