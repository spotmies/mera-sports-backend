/**
 * Knockout results that were not decided by play: walkover (W/O), retired (RET)
 * and disqualified (DSQ). Pure functions over `bracket_data.rounds`.
 *
 * A bracket match decided this way carries
 *   outcome: { type, side: "player1" | "player2" | "both", auto, pair }
 * where `side` is who was absent / retired / disqualified, and `auto` marks a
 * result that follows from an earlier "both absent" match. `pair` records who
 * was in the match, so a mark left behind by re-seeding is ignored. The admin's
 * note is never stored here: bracket_data is public once published.
 *
 * A bracket with no such mark is never changed by anything in this file.
 */

export const OUTCOME_TYPES = ["WALKOVER", "RETIRED", "DISQUALIFIED"];

export const entrantId = (p) => {
    if (p === null || p === undefined) return "";
    if (typeof p !== "object") return String(p).trim();
    const id = String(p.id || p.player_id || p.playerId || "").trim();
    return id.toLowerCase() === "bye" || String(p.name || "").trim().toUpperCase() === "BYE" ? "" : id;
};

export const pairOf = (match) => [entrantId(match?.player1), entrantId(match?.player2)].sort().join("|");

/** The match's outcome mark, or null when the match has since been given other players. */
export const liveOutcome = (match) => (match?.outcome && match.outcome.pair === pairOf(match) ? match.outcome : null);

export const markOutcome = (match, { type, side, auto = false }) => {
    match.winner = side === "both" ? null : side === "player1" ? "player2" : "player1";
    match.outcome = { type, side, auto, pair: pairOf(match) };
};

const index = (rounds) => {
    const byId = new Map();
    const feeders = new Map();
    (rounds || []).forEach((round, roundIndex) => {
        (round?.matches || []).forEach((match, matchIndex) => {
            if (match?.id) byId.set(String(match.id), { match, round, roundIndex, matchIndex });
        });
    });
    for (const { match } of byId.values()) {
        const to = match.winnerTo ? String(match.winnerTo) : "";
        if (!to || !match.winnerToSlot) continue;
        if (!feeders.has(to)) feeders.set(to, {});
        feeders.get(to)[match.winnerToSlot] = match;
    }
    return { byId, feeders };
};

/** Nobody will ever come out of this match. */
const isDead = (match, feeders, seen = new Set()) => {
    if (!match || seen.has(match)) return false;
    seen.add(match);
    if (liveOutcome(match)?.side === "both" && !liveOutcome(match).auto) return true;
    if (entrantId(match.player1) || entrantId(match.player2)) return false;
    const from = feeders.get(String(match.id));
    return isDead(from?.player1, feeders, seen) && isDead(from?.player2, feeders, seen);
};

/**
 * Carry "both absent" forward: an entrant who would have met nobody gets a
 * walkover and advances; a match fed by two dead matches is dead itself.
 * Changes `rounds` in place and returns the ids of the matches it touched.
 */
export function settleWalkovers(rounds) {
    const { byId, feeders } = index(rounds);
    const touched = new Set();
    // Round order, so a walkover made here can lead to another one further on.
    for (const { match, roundIndex } of byId.values()) {
        if (roundIndex === 0 || match.winner || liveOutcome(match)) continue;
        const from = feeders.get(String(match.id));
        if (!from) continue;
        const p1 = entrantId(match.player1);
        const p2 = entrantId(match.player2);
        if (!p1 && !p2) {
            if (!isDead(match, feeders)) continue;
            markOutcome(match, { type: "WALKOVER", side: "both", auto: true });
            touched.add(String(match.id));
            continue;
        }
        if (p1 && p2) continue;
        const emptySlot = p1 ? "player2" : "player1";
        if (!isDead(from[emptySlot], feeders)) continue;
        markOutcome(match, { type: "WALKOVER", side: emptySlot, auto: true });
        touched.add(String(match.id));
        const next = byId.get(String(match.winnerTo || ""))?.match;
        if (next && match.winnerToSlot) {
            next[match.winnerToSlot] = match[match.winner];
            touched.add(String(next.id));
        }
    }
    return [...touched];
}

/**
 * Take back the result of `matchId` and everything that followed from it
 * without being played. Refused once a later match has a real result.
 * `hasResult(id)` says whether the match table already holds a result for a
 * bracket match. Changes `rounds` in place only when it succeeds.
 */
export function revertOutcome(rounds, matchId, hasResult = () => false) {
    const { byId } = index(rounds);
    const start = byId.get(String(matchId))?.match;
    if (!start) return { ok: false, message: "This match is no longer in the bracket." };

    const reopen = [start];
    const clearSlots = [];
    let current = start;
    while (current.winnerTo) {
        const next = byId.get(String(current.winnerTo))?.match;
        if (!next) break;
        const auto = liveOutcome(next)?.auto === true;
        if (!auto && (next.winner || liveOutcome(next) || hasResult(String(next.id)))) {
            return { ok: false, message: "The next match already has a result, so this one cannot be undone." };
        }
        if (current.winner) clearSlots.push([next, current.winnerToSlot]);
        if (!auto) break;
        reopen.push(next);
        current = next;
    }

    for (const [match, slot] of clearSlots) match[slot] = null;
    for (const match of reopen) {
        match.winner = null;
        delete match.outcome;
    }
    const touched = new Set([...reopen, ...clearSlots.map(([m]) => m)].map((m) => String(m.id)));
    // Another "both absent" match may still feed one of these.
    for (const id of settleWalkovers(rounds)) touched.add(id);
    return { ok: true, touched: [...touched] };
}

/** The `matches` columns that a bracket match decided without play should hold. */
export function outcomeColumns(match) {
    const outcome = liveOutcome(match);
    if (!outcome) return null;
    const side = outcome.side === "both" ? "BOTH" : outcome.side === "player1" ? "A" : "B";
    return {
        status: "COMPLETED",
        winner: match.winner ? entrantId(match[match.winner]) : null,
        score: { sets: [], outcome: { type: outcome.type, side, auto: outcome.auto } },
    };
}

// Umpire bookkeeping on a match row: organisers only, never on the public site.
const UMPIRE_ONLY_COLUMNS = ["umpire_id", "umpire_draft", "umpire_draft_at", "umpire_submitted_at"];

/**
 * The admin's note and the umpire bookkeeping stay with the organisers. The
 * public only learns THAT an umpire is scoring a match (in_progress), never the
 * unconfirmed score.
 */
export function withoutOutcomeNotes(matches) {
    return (matches || []).map((m) => {
        if (!m || typeof m !== "object") return m;
        let row = m;
        if (UMPIRE_ONLY_COLUMNS.some((c) => c in row)) {
            const inProgress = Boolean(row.umpire_id && row.umpire_draft && row.status !== "COMPLETED");
            row = { ...row };
            for (const c of UMPIRE_ONLY_COLUMNS) delete row[c];
            if (inProgress) row.in_progress = true;
        }
        if (!row?.score?.outcome?.note) return row;
        const { note, ...outcome } = row.score.outcome;
        return { ...row, score: { ...row.score, outcome } };
    });
}
