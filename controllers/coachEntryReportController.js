/**
 * Admin report: the entries coaches and institute heads made for their players.
 * Read only. The page filters, totals and exports the lines itself.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { getManageableEventIds } from "../middleware/eventAccess.js";
import { accountTypeOf, hasEntries } from "../utils/instituteAccounts.js";

const PAGE = 1000;

const byId = async (table, fields, ids) => {
    const list = [...new Set((ids || []).filter(Boolean).map(String))];
    const found = new Map();
    for (let i = 0; i < list.length; i += 100) {
        const { data, error } = await supabaseAdmin.from(table).select(fields).in("id", list.slice(i, i + 100));
        if (error) throw error;
        for (const row of data || []) found.set(String(row.id), row);
    }
    return found;
};

/** Every row an account entered, in the given events (null = all events). */
const accountRows = async (eventIds) => {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
        let query = supabaseAdmin.from("event_registrations")
            .select("id, event_id, player_id, team_id, registration_no, status, amount_paid, categories, transaction_id, created_at, entered_by, entered_by_name")
            .not("entered_by", "is", null);
        if (eventIds) query = query.in("event_id", eventIds);
        const { data, error } = await query
            .order("created_at", { ascending: false })
            .order("id", { ascending: true })
            .range(from, from + PAGE - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < PAGE) return rows;
    }
};

const nameOf = (u) => `${u?.first_name || ""} ${u?.last_name || ""}`.trim() || u?.name || "";

const listOf = (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : [parsed];
        } catch {
            return [value];
        }
    }
    return value ? [value] : [];
};

const methodOf = (tx) => {
    if (!tx) return null;
    if (tx.payment_mode === "razorpay") return "online";
    if (tx.payment_mode === "cash") return "cash";
    return Number(tx.amount) > 0 ? "qr" : "free";
};

/** GET /api/admin/coach-entries */
export const getCoachEntryReport = async (req, res) => {
    try {
        if (!(await hasEntries())) return res.json({ success: true, available: false, entries: [] });

        // Same scope as Transactions: an admin sees their own events; a superadmin everything.
        const scopedAdminId = req.user?.role === "superadmin" ? req.query.admin_id || null : req.user?.id;
        let eventIds = null;
        if (scopedAdminId) {
            eventIds = Array.from(await getManageableEventIds(scopedAdminId));
            if (eventIds.length === 0) return res.json({ success: true, available: true, entries: [] });
        }

        const rows = await accountRows(eventIds);
        const [players, accounts, events, teams, transactions] = await Promise.all([
            byId("users", "id, player_id, first_name, last_name, name", rows.map((r) => r.player_id)),
            byId("users", "id, account_type", rows.map((r) => r.entered_by)),
            byId("events", "id, name", rows.map((r) => r.event_id)),
            byId("player_teams", "id, team_name, members", rows.map((r) => r.team_id)),
            byId("transactions", "id, amount, payment_mode", rows.map((r) => r.transaction_id)),
        ]);
        // A team's members are the players besides the one holding the entry.
        const memberRows = [...teams.values()].flatMap((t) => listOf(t.members));
        const memberUsers = await byId("users", "id, player_id, first_name, last_name, name", memberRows.map((m) => m?.id));

        const entries = rows.map((r) => {
            const player = players.get(String(r.player_id));
            const account = accounts.get(String(r.entered_by));
            const team = r.team_id ? teams.get(String(r.team_id)) : null;
            return {
                id: r.id,
                registrationNo: r.registration_no,
                date: r.created_at,
                status: r.status,
                amount: Number(r.amount_paid) || 0,
                method: methodOf(transactions.get(String(r.transaction_id))),
                accountId: r.entered_by,
                accountName: r.entered_by_name || "Account",
                // Unknown when the account no longer exists.
                accountType: account ? accountTypeOf(account) : null,
                eventId: r.event_id,
                eventName: events.get(String(r.event_id))?.name || "Event",
                categories: listOf(r.categories),
                player: { id: r.player_id, code: player?.player_id || null, name: nameOf(player) || "Player" },
                teamName: team?.team_name || null,
                members: listOf(team?.members).map((m) => {
                    const user = memberUsers.get(String(m?.id));
                    return {
                        id: m?.id || m?.player_id || m?.name || null,
                        code: user?.player_id || m?.player_id || null,
                        name: nameOf(user) || m?.name || m?.player_id || "Player",
                    };
                }),
            };
        });

        res.json({ success: true, available: true, entries });
    } catch (err) {
        console.error("COACH ENTRY REPORT ERROR:", err);
        res.status(500).json({ message: "Failed to load coach entries" });
    }
};
