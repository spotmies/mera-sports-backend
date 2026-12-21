// A player's history across all their events, year by year, built from the
// same entries My Matches shows (utils/playerMatches.js). Pure: no database.
import { roundSize } from "./playerMatches.js";

const str = (v) => (v == null ? "" : String(v).trim());
const NO_PLACE = 9;

/** Best place a knockout run reached: 1 champion, 2 final, 3 semi final, 4 quarter final, else 9. */
const knockoutPlace = (matches) => {
    const last = [...matches].sort((a, b) => roundSize(a.roundName) - roundSize(b.roundName))[0];
    if (!last) return NO_PLACE;
    const size = roundSize(last.roundName);
    if (last.result === "WON") {
        if (size === 2) return 1;
        return size === 4 ? 2 : size === 8 ? 3 : NO_PLACE;
    }
    if (last.result === "LOST") return size === 2 ? 2 : size === 4 ? 3 : size === 8 ? 4 : NO_PLACE;
    return NO_PLACE;
};

const heatPlace = (heats) => {
    const last = [...heats].filter((h) => h.state === "COMPLETED").sort((a, b) => b.round - a.round || b.heatNumber - a.heatNumber)[0];
    const p = last?.me?.position;
    return p >= 1 && p <= 3 ? p : NO_PLACE;
};

const PLACE_LABEL = { 1: "Champion", 2: "Reached the final", 3: "Reached the semi final", 4: "Reached the quarter final" };

const tally = (matches) => {
    const done = matches.filter((m) => m.state === "COMPLETED");
    return {
        played: done.filter((m) => ["WON", "LOST", "DRAW"].includes(m.result)).length,
        won: done.filter((m) => m.result === "WON").length,
        lost: done.filter((m) => m.result === "LOST").length,
        drawn: done.filter((m) => m.result === "DRAW").length,
    };
};

const entryOf = (entry) => {
    const heats = entry.heats || [];
    const matches = entry.matches || [];
    const record = tally(matches);
    const races = heats.filter((h) => h.state === "COMPLETED").length;
    const place = entry.stage === "KNOCKOUT" ? knockoutPlace(matches) : entry.stage === "HEATS" ? heatPlace(heats) : NO_PLACE;
    return {
        key: entry.key,
        category: entry.category,
        stage: entry.stage,
        stageTitle: entry.stageTitle,
        result: { label: entry.status.label, tone: entry.status.tone, group: entry.status.group, place },
        record,
        races,
        link: entry.link,
        matches: matches.map((m) => ({
            level: m.level,
            opponent: m.opponent ? { name: m.opponent.name, members: m.opponent.members } : null,
            score: m.score,
            result: m.result,
            state: m.state,
        })),
        heats: heats.map((h) => ({ name: h.name, state: h.state, position: h.me.position, time: h.me.time, outcome: h.me.outcome, lanes: h.lanes.length })),
    };
};

const yearOf = (event) => {
    const m = /^(\d{4})/.exec(str(event.start_date));
    return m ? Number(m[1]) : null;
};

const blank = () => ({ events: 0, entries: 0, played: 0, won: 0, lost: 0, drawn: 0, races: 0, titles: 0, podiums: 0, bestPlace: NO_PLACE });

const add = (sum, entry) => {
    sum.entries += 1;
    sum.played += entry.record.played;
    sum.won += entry.record.won;
    sum.lost += entry.record.lost;
    sum.drawn += entry.record.drawn;
    sum.races += entry.races;
    if (entry.stage === "KNOCKOUT" && entry.result.place === 1) sum.titles += 1;
    if (entry.result.place <= 3) sum.podiums += 1;
    sum.bestPlace = Math.min(sum.bestPlace, entry.result.place);
};

/**
 * @param events [{ event, entries }] as loadPlayerEntries returns them
 * @returns { totals, years: [{ year, ...numbers, bestLabel, items: [{ event, entries }] }] }
 */
export const buildHistory = (events) => {
    const byYear = new Map();
    for (const { event, entries } of events) {
        if (!entries.length) continue;
        const year = yearOf(event);
        if (!byYear.has(year)) byYear.set(year, { year, ...blank(), items: [] });
        const bucket = byYear.get(year);
        const built = entries.map(entryOf).sort((a, b) => a.result.place - b.result.place || String(a.category.label).localeCompare(String(b.category.label)));
        bucket.events += 1;
        built.forEach((e) => add(bucket, e));
        bucket.items.push({ event: { id: event.id, publicId: str(event.public_id) || String(event.id), name: event.name, startDate: event.start_date || null, endDate: event.end_date || null }, entries: built });
    }
    const years = [...byYear.values()]
        .sort((a, b) => (b.year ?? -1) - (a.year ?? -1))
        .map((y) => ({
            ...y,
            bestLabel: PLACE_LABEL[y.bestPlace] || "",
            items: y.items.sort((a, b) => String(b.event.startDate || "").localeCompare(String(a.event.startDate || ""))),
        }));
    const totals = blank();
    for (const y of years) {
        totals.events += y.events; totals.entries += y.entries; totals.played += y.played; totals.won += y.won;
        totals.lost += y.lost; totals.drawn += y.drawn; totals.races += y.races; totals.titles += y.titles; totals.podiums += y.podiums;
        totals.bestPlace = Math.min(totals.bestPlace, y.bestPlace);
    }
    return { totals: { ...totals, bestLabel: PLACE_LABEL[totals.bestPlace] || "" }, years };
};
