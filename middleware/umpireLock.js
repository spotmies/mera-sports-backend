/**
 * Keeps an admin's score from replacing a result an umpire has submitted: that
 * is changed only by "Correct result", which keeps a reason and history.
 *
 * While a match is still being played both may score it; whoever saves the
 * final result first decides it.
 *
 * Mounted on the admin's score routes only. The umpire's own submit calls the
 * same controllers directly (utils/umpireScoring.js runHandler), so it never
 * passes through here.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";

const COLUMNS = "id, category_id, status, umpire_id, umpire_submitted_at";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const rowsOf = async (query) => {
    const { data, error } = await query;
    if (!error) return data || [];
    // Before the umpire migration the columns do not exist: nothing to protect.
    if (error.code === "42703" || error.code === "PGRST204") return [];
    throw error;
};

const byIds = (ids) => {
    const wanted = ids.map(String).filter((id) => UUID.test(id));
    return wanted.length ? rowsOf(supabaseAdmin.from("matches").select(COLUMNS).in("id", wanted)) : [];
};

const isSubmitted = (m) => m.status === "COMPLETED" && Boolean(m.umpire_submitted_at);

const nameOf = async (umpireId) => {
    const { data } = await supabaseAdmin.from("umpires").select("name").eq("id", umpireId).maybeSingle();
    return data?.name ? `Umpire ${data.name}` : "The umpire";
};

const guard = (find, replacesResult) => async (req, res, next) => {
    try {
        const rows = await find(req);
        const done = replacesResult(req) && rows.find(isSubmitted);
        if (done) {
            return res.status(409).json({
                success: false,
                code: "UMPIRE_SUBMITTED",
                message: `This result was submitted by ${await nameOf(done.umpire_id)}. Use "Correct result" to change it.`,
            });
        }
        next();
    } catch (err) {
        console.error("UMPIRE LOCK ERROR:", err?.message || err);
        res.status(500).json({ success: false, message: "Could not check whether an umpire is scoring. Please try again." });
    }
};

/** POST /matches/:eventId/finalize */
export const lockFinalize = guard(
    (req) => byIds((Array.isArray(req.body?.matches) ? req.body.matches : []).map((m) => m?.matchId)),
    () => true,
);

/** PUT /matches/:matchId/score. Reopening a match (status SCHEDULED) is a reset, not a second result. */
export const lockScore = guard((req) => byIds([req.params.matchId]), (req) => req.body?.status !== "SCHEDULED");

/** POST /matches/:matchId/outcome */
export const lockOutcome = guard((req) => byIds([req.params.matchId]), () => true);

/**
 * POST .../bracket/result. matchId is the draw's own id ("R1-M1"), shared by
 * every category. "propagation" only moves a saved winner on, so a submitted
 * result does not stop it.
 */
export const lockBracketResult = guard(
    async (req) => {
        const matchId = req.body?.matchId;
        if (!matchId) return [];
        const keys = [req.params.categoryId, req.body?.categoryLabel].filter(Boolean).map(String);
        const rows = await rowsOf(
            supabaseAdmin.from("matches").select(COLUMNS).eq("event_id", String(req.params.id)).eq("bracket_match_id", matchId),
        );
        return rows.filter((m) => keys.includes(String(m.category_id)));
    },
    (req) => !req.body?.propagation,
);
