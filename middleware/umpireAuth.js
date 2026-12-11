import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import { cacheDel, cacheGet, cacheSet } from "../config/redisClient.js";
import { supabaseAdmin } from "../config/supabaseClient.js";

dotenv.config({ quiet: true });

// --------------------------------------------------------------------------
// Umpire sessions
//   Umpire tokens are signed with their own key (JWT_SECRET + ":umpire"), so
//   an umpire token is refused everywhere else: authenticateUser, verifyAdmin,
//   the player and institute guards all verify with JWT_SECRET alone. The
//   reverse holds too: no player or admin token passes verifyUmpire.
//
//   As with admins, the token only proves identity. The account is re-read
//   (cached ~60s), so turning an umpire off ends their access within a minute.
// --------------------------------------------------------------------------
const UMPIRE_TOKEN_TTL = "14d";
const UMPIRE_AUTH_TTL_SECONDS = 60;
const umpireAuthCacheKey = (id) => `umpire:auth:${id}`;

const umpireSecret = () => {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("JWT_SECRET is not configured");
    return `${secret}:umpire`;
};

export const signUmpireToken = (umpire) =>
    jwt.sign({ id: umpire.id, role: "umpire" }, umpireSecret(), { expiresIn: UMPIRE_TOKEN_TTL });

export const invalidateUmpireAuthCache = (umpireId) => cacheDel(umpireAuthCacheKey(umpireId));

const loadUmpire = async (id) => {
    const cached = await cacheGet(umpireAuthCacheKey(id));
    if (cached) return cached;
    const { data, error } = await supabaseAdmin
        .from("umpires")
        .select("id, name, mobile, active")
        .eq("id", id)
        .maybeSingle();
    if (error) throw error;
    const account = data || { missing: true };
    await cacheSet(umpireAuthCacheKey(id), account, UMPIRE_AUTH_TTL_SECONDS);
    return account;
};

export const verifyUmpire = async (req, res, next) => {
    let decoded;
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            return res.status(401).json({ error: "Please sign in", code: "UMPIRE_SIGN_IN" });
        }
        decoded = jwt.verify(authHeader.split(" ")[1], umpireSecret());
    } catch (err) {
        const expired = err.name === "TokenExpiredError";
        return res.status(401).json({
            error: expired ? "Your session has ended. Please sign in again." : "Please sign in",
            code: "UMPIRE_SIGN_IN",
        });
    }
    if (!decoded?.id || decoded.role !== "umpire") {
        return res.status(401).json({ error: "Please sign in", code: "UMPIRE_SIGN_IN" });
    }

    let account;
    try {
        account = await loadUmpire(decoded.id);
    } catch (err) {
        console.error("UMPIRE AUTH DB ERROR:", err.message || err);
        return res.status(503).json({ error: "Database unavailable, please retry" });
    }
    if (account.missing) {
        return res.status(401).json({ error: "This umpire account no longer exists", code: "UMPIRE_SIGN_IN" });
    }
    if (!account.active) {
        return res.status(403).json({ error: "This umpire account is turned off. Contact the organiser.", code: "UMPIRE_INACTIVE" });
    }

    req.umpire = { id: account.id, name: account.name, mobile: account.mobile };
    next();
};
