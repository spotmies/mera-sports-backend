import bcrypt from "bcryptjs";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { calculateAge, resolveAge } from "../utils/age.js";
import { INDIAN_MOBILE_MESSAGE, cleanMobileDigits, normalizeIndianMobile } from "../utils/phone.js";
import { FAMILY_LIMIT_MESSAGE, getFamilyUsers, MAX_FAMILY_MEMBERS, STORED_RELATION } from "../utils/family.js";
import { attemptWait, clearAttempts, takeAttempt, waitText } from "../utils/attemptLimit.js";
import { firstPassword, validDob } from "../utils/dobPassword.js";
import { createNotification } from "../services/notificationService.js";
import {
    mobileOtpSessionMatches,
    sendEmailOtp,
    sendMobileOtp,
    verifyEmailOtp,
    verifyMobileOtp
} from "../services/otpService.js";
import { sendRegistrationSuccessEmail } from "../utils/mailer.js";
import { normalizeWhatsAppNumber, sendWelcomeWhatsApp } from "../utils/whatsapp.js";
import { bareMobileOf, withMobileLock } from "../utils/mobileLock.js";
import { getNextPlayerId } from "../utils/playerIdHelper.js";
import { uploadBase64 } from "../utils/uploadHelper.js";
import { cleanFlatBuildingWing, cleanTshirtSize, normalizeGender } from "../utils/playerProfileFields.js";
import { invalidateDashboardCache } from "../utils/dashboardCache.js";
import { ACCOUNT_TYPES, accountFields, isMissingColumn } from "../utils/instituteAccounts.js";
import { logProfileChanges } from "../utils/profileChangeLog.js";
import { alreadyRegisteredMessage, nameOfPlayer, samePlayerKey } from "../utils/samePlayer.js";

/* ================= FORGOT PASSWORD ================= */

/**
 * Player forgot-password: step 1 of 3.
 *
 * Unlike /auth/send-otp and /auth/send-mobile-otp (registration OTP senders,
 * which must accept ANY address/number since the person isn't registered
 * yet), this checks the identifier belongs to an existing account BEFORE
 * sending anything. The forgot-password screen used to call those
 * registration endpoints directly, so entering an unregistered mobile number
 * still fired a real WhatsApp OTP — wasted API spend, and no other step in
 * the flow would have refused it either (verify is keyed by session id, and
 * resetPassword's own "user not found" check only runs after OTP verify).
 *
 * Mirrors sendInstituteForgotPasswordOtp below, which solved the same
 * problem for institute accounts; this covers both player OTP channels.
 */
export const sendForgotPasswordOtp = async (req, res) => {
    try {
        const { method, value, userId } = req.body;
        if (!method || !value) {
            return res.status(400).json({ success: false, message: "Method and value are required" });
        }

        if (method === 'mobile') {
            // Same normalization resetPassword uses: registration stores mobile as
            // a bare 10-digit string, but a "+91" prefix or leading 0 is a normal
            // thing to type here.
            const normalized = normalizeWhatsAppNumber(value);
            const bareMobile = normalized ? normalized.slice(2) : String(value).trim();

            // Family accounts share one mobile number (parent + children), so this
            // can legitimately match several rows. .maybeSingle() errors on >1 row,
            // which surfaced as "No account is registered". resetPassword picks the
            // parent account out of the same set.
            const { data: mobileUsers, error: lookupError } = await supabaseAdmin.from("users").select("*").eq("mobile", bareMobile).eq("role", "player");
            if (lookupError) throw lookupError;
            if (!mobileUsers || mobileUsers.length === 0) {
                return res.status(404).json({ success: false, message: "No account is registered with this mobile number." });
            }

            // Shared number: ask which account BEFORE spending an OTP. Nothing is
            // verified yet, so the list is deliberately minimal (name, relation,
            // age) - no player id, photo or contact details.
            if (mobileUsers.length > 1) {
                if (!userId) {
                    const profiles = await withFamilyRelations(mobileUsers);
                    return res.json({
                        success: true,
                        requiresAccountSelection: true,
                        profiles: profiles.map(p => {
                            const summary = toProfileSummary(p);
                            return { id: p.id, name: summary.name, age: summary.age };
                        }),
                    });
                }
                if (!mobileUsers.some(u => u.id === userId)) {
                    return res.status(400).json({ success: false, message: "That account does not use this mobile number." });
                }
            }

            // The same count as every other WhatsApp OTP for this number.
            if (!(await takeAttempt(`otp-send:${bareMobile}`, OTP_MAX_SENDS, OTP_WINDOW_SECONDS))) {
                return res.status(429).json({ success: false, message: "Too many OTP requests for this number. Please try again in 10 minutes." });
            }
            const result = await sendMobileOtp(value);
            return res.json({ success: true, sessionId: result.sessionId, message: "OTP sent to your registered WhatsApp number" });
        }

        if (method === 'email') {
            const email = String(value).trim();
            const { data: user } = await supabaseAdmin.from("users").select("id").eq("email", email).maybeSingle();
            if (!user) {
                return res.status(404).json({ success: false, message: "No account is registered with this email." });
            }

            if (!(await takeAttempt(`otp-send:${email.toLowerCase()}`, OTP_MAX_SENDS, OTP_WINDOW_SECONDS))) {
                return res.status(429).json({ success: false, message: "Too many OTP requests for this email. Please try again in 10 minutes." });
            }
            await sendEmailOtp(email);
            return res.json({ success: true, message: "OTP sent to your registered email" });
        }

        return res.status(400).json({ success: false, message: "Invalid method" });
    } catch (err) {
        console.error("SEND FORGOT PASSWORD OTP ERROR:", err.message);
        res.status(500).json({ success: false, message: "Failed to send OTP. Please try again." });
    }
};

// Verifies a forgot-password OTP and issues a short-lived reset token.
// This is what binds the reset to a proven OTP — resetPassword below refuses
// to run without a valid token, so the reset can never be called directly.
// Accounts on a shared number, adults first.
const withFamilyRelations = async (users) =>
    [...users].sort((x, y) => (resolveAge(y) ?? 0) - (resolveAge(x) ?? 0));

export const verifyForgotPasswordOtp = async (req, res) => {
    try {
        const { method, value, otp, sessionId, userId } = req.body;
        if (!method || !value || !otp) {
            return res.status(400).json({ message: "Missing verification data" });
        }

        let verified = false;
        let tryKey;
        if (method === 'mobile') {
            if (!sessionId) return res.status(400).json({ message: "Missing session. Please resend the OTP." });
            // The code must have been sent to THIS number. Without it, a code
            // sent to your own number could be used to reset someone else's.
            if (!mobileOtpSessionMatches(sessionId, value)) {
                return res.status(400).json({ success: false, message: "This OTP was not sent to that mobile number. Please request a new OTP." });
            }
            tryKey = `otp-try:${normalizeIndianMobile(value) || bareMobileOf(value)}`;
        } else if (method === 'email') {
            tryKey = `otp-try:${String(value).trim().toLowerCase()}`;
        } else {
            return res.status(400).json({ message: "Invalid method" });
        }
        if (!(await takeAttempt(tryKey, OTP_MAX_TRIES, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many wrong attempts. Please try again in 10 minutes." });
        }
        verified = method === 'mobile' ? await verifyMobileOtp(sessionId, otp) : await verifyEmailOtp(value, otp);

        if (!verified) {
            return res.status(400).json({ success: false, message: "Invalid OTP or session expired" });
        }
        await clearAttempts(tryKey);

        // A mobile number can belong to several accounts (a parent and their
        // children). The OTP only proves control of the number, so the person
        // then chooses which account to reset; the token pins the allowed set so
        // resetPassword cannot be pointed at an unrelated user id.
        let profiles = [];
        if (method === 'mobile') {
            const normalized = normalizeWhatsAppNumber(value);
            const bareMobile = normalized ? normalized.slice(2) : String(value).trim();
            const { data: sharing, error: sharingError } = await supabaseAdmin
                .from("users")
                .select("*")
                .eq("mobile", bareMobile)
                .eq("role", "player");
            if (sharingError) throw sharingError;
            if ((sharing || []).length > 1) {
                const preChosen = userId && sharing.find(u => u.id === userId);
                // Already chosen before the OTP was sent: pin the token to that
                // account only. Otherwise fall back to choosing after verification.
                profiles = preChosen ? [preChosen] : await withFamilyRelations(sharing);
            }
        }

        // Reset token is bound to this exact method+value and expires in 10 minutes
        const resetToken = jwt.sign(
            { type: 'password_reset', method, value, ...(profiles.length > 0 ? { ids: profiles.map(p => p.id) } : {}) },
            process.env.JWT_SECRET,
            { expiresIn: "10m" }
        );

        res.json({
            success: true,
            resetToken,
            ...(profiles.length > 1 ? { requiresAccountSelection: true, profiles: profiles.map(toProfileSummary) } : {}),
        });
    } catch (err) {
        console.error("FORGOT PASSWORD VERIFY OTP ERROR:", err.message);
        res.status(500).json({ success: false, message: "Verification failed" });
    }
};

/**
 * Institute forgot-password: step 1 of 3.
 *
 * Institutes sign in with their email, so this flow is email-only — there is no
 * mobile branch to mirror the player flow's WhatsApp option.
 *
 * Why this exists instead of reusing /auth/send-otp: that endpoint mails an OTP
 * to ANY address without checking it belongs to an account. An institute who
 * mistyped their email would get a code, enter it successfully, and only then
 * hit "User not found" at the reset step — after burning an OTP and two minutes.
 * Checking here fails fast, at the point where the mistake was made.
 *
 * Steps 2 and 3 deliberately reuse the shared /auth/forgot-password/verify-otp
 * and /reset endpoints: users.email is UNIQUE, so resolving by email hits
 * exactly one row. Since an OTP is only ever issued here for an institutehead
 * account, a token from this flow cannot be turned against a player or admin.
 *
 * This reports "no institute account" plainly rather than returning a generic
 * success. loginInstitute already answers the same question to anyone who asks
 * ("This account is not registered as an institute."), so masking it here would
 * cost real usability and buy no secrecy that the login form does not already
 * give away.
 */
export const sendInstituteForgotPasswordOtp = async (req, res) => {
    try {
        // Trim only — deliberately NOT lowercased. Postgres `.eq` is case-sensitive
        // and loginInstitute matches the email exactly as typed, so normalising
        // case here would break password reset for any account registered with a
        // capital letter while its login kept working. The OTP store, the verify
        // step and the reset all key off this same string, so they stay in sync.
        const email = String(req.body?.email || "").trim();
        if (!email) {
            return res.status(400).json({ success: false, message: "Email is required" });
        }

        const { data: user, error } = await supabaseAdmin
            .from("users")
            .select("id, role, verification")
            .eq("email", email)
            .maybeSingle();

        if (error) throw error;

        if (!user || user.role !== "institutehead") {
            return res.status(404).json({
                success: false,
                message: "No institute account is registered with this email."
            });
        }

        // A rejected institute cannot log in even with the correct password, so
        // letting them set a new one would just hand them a working credential
        // for a door that stays shut. Pending accounts are allowed through —
        // they are awaiting approval, not refused.
        if (user.verification === "rejected") {
            return res.status(403).json({
                success: false,
                code: "INSTITUTE_REJECTED",
                message: "Your institute application was rejected. Please contact admin."
            });
        }

        if (!(await takeAttempt(`otp-send:${email.toLowerCase()}`, OTP_MAX_SENDS, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many OTP requests for this email. Please try again in 10 minutes." });
        }
        await sendEmailOtp(email);
        res.json({ success: true, message: "OTP sent to your registered email" });

    } catch (err) {
        console.error("INSTITUTE FORGOT PASSWORD OTP ERROR:", err.message);
        res.status(500).json({ success: false, message: "Failed to send OTP. Please try again." });
    }
};

export const resetPassword = async (req, res) => {
    try {
        const { method, value, newPassword, resetToken, userId } = req.body;
        if (!method || !value || !newPassword || !resetToken) {
            return res.status(400).json({ message: "Missing reset data" });
        }
        if (String(newPassword).length < 6) {
            return res.status(400).json({ message: "Password must be at least 6 characters" });
        }

        // Require a valid, unexpired reset token issued by verifyForgotPasswordOtp,
        // bound to the same method+value. Without this the endpoint would let anyone
        // reset any account's password just by knowing its email/mobile.
        let decoded;
        try {
            decoded = jwt.verify(resetToken, process.env.JWT_SECRET);
        } catch {
            return res.status(401).json({ message: "Reset session expired. Please verify OTP again." });
        }
        if (decoded.type !== 'password_reset' || decoded.method !== method || decoded.value !== value) {
            return res.status(401).json({ message: "Invalid reset session. Please verify OTP again." });
        }

        let user = null;

        if (method === 'mobile') {
            // Registration stores mobile as a bare 10-digit string (Register.tsx
            // strips it to exactly that), but nothing stops someone from typing
            // "+91..." or a leading 0 into the forgot-password box — OTP send and
            // verify both tolerate that (WhatsApp delivery normalizes it, and
            // verification is keyed by sessionId, not the number), so the user
            // sails through the whole flow only to hit "User not found" here on a
            // raw string mismatch. Normalize the same way before the lookup.
            const normalized = normalizeWhatsAppNumber(value);
            const bareMobile = normalized ? normalized.slice(2) : value;

            // Shared number: the user chose an account after the OTP step, and the
            // token lists which ones were on offer.
            if (Array.isArray(decoded.ids) && decoded.ids.length > 0) {
                if (!userId || !decoded.ids.includes(userId)) {
                    return res.status(400).json({ message: "Please choose which account to reset." });
                }
                const { data: chosen } = await supabaseAdmin.from("users").select("id").eq("id", userId).maybeSingle();
                if (!chosen) return res.status(404).json({ message: "User not found" });
                user = chosen;
            }

            const { data: mobileUsers } = await supabaseAdmin.from("users").select("id").eq('mobile', bareMobile);
            if (!user) {
            if (!mobileUsers || mobileUsers.length === 0) return res.status(404).json({ message: "User not found" });

            const { data: familyRels } = await supabaseAdmin
                .from("family_relations")
                .select("of_player_id")
                .in("of_player_id", mobileUsers.map(u => u.id));

            const familyMemberIds = new Set((familyRels || []).map(r => r.of_player_id));
            user = mobileUsers.find(u => !familyMemberIds.has(u.id)) || mobileUsers[0];
            }

        } else if (method === 'email') {
            const { data } = await supabaseAdmin.from("users").select("id").eq('email', value).maybeSingle();
            if (!data) return res.status(404).json({ message: "User not found" });
            user = data;
        } else {
            return res.status(400).json({ message: "Invalid method" });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 12);

        const { error } = await supabaseAdmin
            .from("users")
            .update({ password: hashedPassword })
            .eq("id", user.id);

        if (error) throw error;

        res.json({ success: true, message: "Password updated successfully" });

    } catch (err) {
        console.error("RESET PASSWORD ERROR:", err);
        res.status(500).json({ message: "Failed to reset password" });
    }
};

/* ================= SECURITY VERIFICATION (PROFILE UPDATE / PASSWORD CHANGE) ================= */

// Partly hidden address for "OTP sent to ..." copy: ma******@gmail.com / XXXXXX3210.
const maskOtpDestination = (method, value) => {
    const raw = String(value || "").trim();
    if (!raw) return "";
    if (method === "email") {
        const [local, domain] = raw.split("@");
        if (!domain) return raw;
        const shown = local.slice(0, Math.min(2, local.length));
        return `${shown}${"*".repeat(Math.max(local.length - shown.length, 3))}@${domain}`;
    }
    const digits = raw.replace(/\D/g, "");
    if (digits.length <= 4) return digits;
    return "X".repeat(digits.length - 4) + digits.slice(-4);
};

export const sendVerificationOtp = async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ message: "No token provided" });
        const token = authHeader.split(" ")[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const userId = decoded.id;

        const { method } = req.body; // 'email' or 'mobile'

        const { data: user, error } = await supabaseAdmin
            .from("users")
            .select("email, mobile")
            .eq("id", userId)
            .maybeSingle();

        if (error || !user) return res.status(404).json({ message: "User not found" });

        if (method === 'mobile') {
            if (!user.mobile) return res.status(400).json({ message: "No mobile number registered" });

            const result = await sendMobileOtp(user.mobile);
            res.json({ success: true, method: 'mobile', sessionId: result.sessionId, sentTo: maskOtpDestination('mobile', user.mobile) });

        } else if (method === 'email') {
            if (!user.email) return res.status(400).json({ message: "No email registered" });

            // Use Supabase Auth logic directly for existing users or our service
            // The service tries to Create, which might not be needed here if they already exist,
            // but signInWithOtp works for existing users too.
            // Let's use the service but wrap error handling if specialized.
            await sendEmailOtp(user.email);
            res.json({ success: true, method: 'email', sentTo: maskOtpDestination('email', user.email) });
        } else {
            res.status(400).json({ message: "Invalid verification method" });
        }

    } catch (err) {
        console.error("SEND VERIFICATION OTP ERROR:", err.message);
        res.status(500).json({ message: "Failed to send verification OTP" });
    }
};

export const verifyVerificationOtp = async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ message: "No token provided" });
        const token = authHeader.split(" ")[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const userId = decoded.id;

        const { method, otp, sessionId } = req.body;

        const { data: user } = await supabaseAdmin
            .from("users")
            .select("email, mobile")
            .eq("id", userId)
            .maybeSingle();

        let verified = false;

        if (method === 'mobile') {
            // Only a code sent to this account's own number counts.
            verified = mobileOtpSessionMatches(sessionId, user?.mobile) && await verifyMobileOtp(sessionId, otp);
        } else if (method === 'email') {
            verified = await verifyEmailOtp(user.email, otp);
        }

        if (verified) {
            // Generate SHORT-LIVED Verification Token (5 Minutes)
            const verificationToken = jwt.sign(
                { id: userId, type: 'verification' },
                process.env.JWT_SECRET,
                { expiresIn: "5m" }
            );
            res.json({ success: true, verificationToken });
        } else {
            res.status(400).json({ message: "Invalid OTP" });
        }

    } catch (err) {
        console.error("VERIFY VERIFICATION OTP ERROR:", err);
        res.status(500).json({ message: "Verification failed" });
    }
};

/* ================= OTP ROUTES (REGISTRATION) ================= */

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const sendRegistrationOtp = async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) return res.status(400).json({ message: "Email is required" });
        if (typeof email !== "string" || !EMAIL_FORMAT_REGEX.test(email.trim())) {
            return res.status(400).json({ message: "Invalid email address format" });
        }

        if (!(await takeAttempt(`otp-send:${email.trim().toLowerCase()}`, OTP_MAX_SENDS, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many OTP requests for this email. Please try again in 10 minutes." });
        }

        await sendEmailOtp(email);
        res.json({ success: true, message: "OTP sent to email" });

    } catch (err) {
        console.error("SEND OTP ERROR:", err.message);
        res.status(500).json({ success: false, message: "Failed to send OTP: " + err.message });
    }
};

export const verifyRegistrationOtp = async (req, res) => {
    try {
        const { email, otp } = req.body;
        if (!email || !otp) return res.status(400).json({ message: "Email and OTP are required" });

        const tryKey = `otp-try:${String(email).trim().toLowerCase()}`;
        if (!(await takeAttempt(tryKey, OTP_MAX_TRIES, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many wrong attempts. Please try again in 10 minutes." });
        }
        const verified = await verifyEmailOtp(email, otp);

        if (verified) {
            await clearAttempts(tryKey);
            // Proof for register-player: this email was verified, so the form's
            // "OTP done" is no longer taken on the page's word.
            const emailVerificationToken = jwt.sign(
                { type: "email_verified", email: String(email).trim().toLowerCase() },
                process.env.JWT_SECRET,
                { expiresIn: "30m" }
            );
            res.json({ success: true, message: "OTP Verified Successfully", emailVerificationToken });
        } else {
            res.status(400).json({ success: false, message: "Invalid OTP or Session Expired" });
        }
    } catch (err) {
        console.error("VERIFY OTP ERROR:", err.message);
        res.status(500).json({ success: false, message: "Server error during verification" });
    }
};

export const sendMobileRegistrationOtp = async (req, res) => {
    try {
        const mobile = normalizeIndianMobile(req.body.mobile);
        if (!mobile) return res.status(400).json({ success: false, message: INDIAN_MOBILE_MESSAGE });
        // The same count as the pop-up sign-in, so the two cannot be used to double it.
        if (!(await takeAttempt(`otp-send:${mobile}`, OTP_MAX_SENDS, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many OTP requests for this number. Please try again in 10 minutes." });
        }
        const result = await sendMobileOtp(mobile);
        res.json({ success: true, sessionId: result.sessionId, message: "OTP sent to mobile" });
    } catch (err) {
        console.error("SEND MOBILE OTP ERROR:", err.message);
        res.status(500).json({ success: false, message: "Failed to send Mobile OTP" });
    }
};

export const verifyMobileRegistrationOtp = async (req, res) => {
    try {
        const { mobile, otp, sessionId } = req.body;
        // The session must belong to the number being registered — otherwise an
        // OTP from your own phone could "verify" someone else's family number.
        if (!mobileOtpSessionMatches(sessionId, mobile)) {
            return res.status(400).json({ success: false, message: "This OTP was not sent to that mobile number. Please request a new OTP." });
        }
        const tryKey = `otp-try:${normalizeIndianMobile(mobile) || bareMobileOf(mobile)}`;
        if (!(await takeAttempt(tryKey, OTP_MAX_TRIES, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many wrong attempts. Please try again in 10 minutes." });
        }
        const verified = await verifyMobileOtp(sessionId, otp);

        if (verified) {
            await clearAttempts(tryKey);
            // Proof for register-player, which requires it to join a number that
            // is already in use.
            const mobileVerificationToken = jwt.sign(
                { type: "mobile_verified", mobile: bareMobileOf(mobile) },
                process.env.JWT_SECRET,
                { expiresIn: "30m" }
            );
            res.json({ success: true, message: "Mobile OTP Verified Successfully", mobileVerificationToken });
        } else {
            res.status(400).json({ success: false, message: "Invalid Mobile OTP" });
        }
    } catch (err) {
        console.error("VERIFY MOBILE OTP ERROR:", err.message);
        res.status(500).json({ success: false, message: "Verification failed" });
    }
};

/* ================= CHECK CONFLICT ================= */

export const checkUserConflict = async (req, res) => {
    try {
        const { email, aadhaar, dob } = req.body;
        const mobile = cleanMobileDigits(req.body.mobile);
        if (!mobile) {
            return res.status(400).json({ message: "Mobile is required for check." });
        }

        // Email is optional for minors, so it only joins the lookup when given.
        // Concatenating an empty value into the filter would produce
        // `email.eq.` and PostgREST rejects the entire `or`, which silently
        // turned every conflict check for an email-less minor into "no
        // conflicts" — including a genuinely duplicate aadhaar.
        const normalizedEmail = email ? email.trim() : null;
        const filters = [`mobile.eq.${mobile}`];
        if (normalizedEmail) filters.push(`email.eq.${normalizedEmail}`);
        if (aadhaar) filters.push(`aadhaar.eq.${aadhaar}`);

        const { data: existingUsers, error } = await supabaseAdmin
            .from("users")
            .select("id, mobile, email, aadhaar, age, dob, role")
            .or(filters.join(','));
        if (error) throw error;

        // A number already in use is not a conflict: anyone may join it, at any
        // age, after a WhatsApp OTP to it, and becomes part of that family.
        // The form uses sharedMobile to insist on the WhatsApp OTP.
        const sharedMobile = (existingUsers || []).some(u => u.mobile == mobile && u.role === 'player');

        if (existingUsers && existingUsers.length > 0) {
            const conflicts = new Set();
            const messages = [];
            existingUsers.forEach(user => {
                if (normalizedEmail && user.email == normalizedEmail) conflicts.add("Email");
                if (aadhaar && user.aadhaar == aadhaar) conflicts.add("Aadhaar");
            });
            for (const field of ["Email", "Aadhaar"]) {
                if (conflicts.has(field)) messages.push(`${field} is already registered.`);
            }

            if (conflicts.size > 0) {
                const conflictList = Array.from(conflicts);
                const fieldStr = conflictList.join(' / ');
                return res.json({
                    conflict: true,
                    conflicts: conflictList,
                    messages,
                    message: `${fieldStr} already exists.`
                });
            }
        }

        res.json({ conflict: false, sharedMobile });

    } catch (err) {
        console.error("CHECK CONFLICT ERROR:", err);
        res.status(500).json({ message: "Server error checking conflicts" });
    }
};

/* ================= SHARED NUMBER = FAMILY ================= */

// The token verifyMobileRegistrationOtp issues, for this exact number.
const hasVerifiedMobile = (token, mobile) => {
    if (!token) return false;
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        return decoded.type === "mobile_verified" && decoded.mobile === bareMobileOf(mobile);
    } catch {
        return false;
    }
};

// The token verifyRegistrationOtp issues, for this exact email.
const hasVerifiedEmail = (token, email) => {
    if (!token || !email) return false;
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        return decoded.type === "email_verified" && decoded.email === String(email).trim().toLowerCase();
    } catch {
        return false;
    }
};

// Oldest first; unknown ages last; ties keep the earliest registered.
const oldestFirst = (a, b) =>
    (resolveAge(b) ?? -1) - (resolveAge(a) ?? -1)
    || new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime();

/**
 * Link a newly registered account into the family of the number it shares.
 *
 * One number = one family. Every "root" on the number (an existing family's
 * anchor, or an account in no family yet) is merged into one family anchored
 * on the oldest person. The anchor is storage only. Everyone in a family has
 * the same rights, with no roles or tags (see utils/family.js).
 */
const joinMobileFamily = async (newcomer, onNumber) => {
    const others = onNumber.filter(u => u.id !== newcomer.id);
    if (others.length === 0) return;
    const ids = others.map(u => u.id);

    const { data: memberRels, error: memberRelsError } = await supabaseAdmin
        .from("family_relations")
        .select("head_player_id, of_player_id")
        .in("of_player_id", ids);
    if (memberRelsError) throw memberRelsError;

    const memberIds = new Set((memberRels || []).map(r => r.of_player_id));
    const rootIds = new Set([
        ...(memberRels || []).map(r => r.head_player_id),
        ...others.filter(u => !memberIds.has(u.id)).map(u => u.id),
    ]);
    rootIds.delete(newcomer.id);

    const users = new Map(others.map(u => [u.id, u]));
    const missing = [...rootIds].filter(id => !users.has(id));
    if (missing.length > 0) {
        const { data, error } = await supabaseAdmin.from("users").select("id, age, dob, created_at").in("id", missing);
        if (error) throw error;
        for (const u of data || []) users.set(u.id, u);
    }

    const roots = [...rootIds].map(id => users.get(id)).filter(Boolean);
    // The oldest person on the number, members included: a father a child
    // added in the Family tab still outranks a mother signing up later.
    const head = [newcomer, ...roots, ...others].sort(oldestFirst)[0];
    const touched = new Set([head.id]);

    for (const root of [newcomer, ...roots]) {
        touched.add(root.id);
        if (root.id === head.id) continue;

        // A root that headed a family hands its members over to the new head.
        const { data: moving, error: movingError } = await supabaseAdmin
            .from("family_relations")
            .select("id, of_player_id")
            .eq("head_player_id", root.id);
        if (movingError) throw movingError;
        if ((moving || []).length > 0) {
            const { data: movingUsers, error: movingUsersError } = await supabaseAdmin
                .from("users").select("id, age, dob").in("id", moving.map(r => r.of_player_id));
            if (movingUsersError) throw movingUsersError;
            const byId = new Map((movingUsers || []).map(u => [u.id, u]));
            for (const rel of moving) {
                touched.add(rel.of_player_id);
                // The new head may itself have been this root's member (a
                // signup merged by a concurrent one): drop that row rather
                // than make them their own member.
                const { error } = rel.of_player_id === head.id
                    ? await supabaseAdmin.from("family_relations").delete().eq("id", rel.id)
                    : await supabaseAdmin
                        .from("family_relations")
                        .update({ head_player_id: head.id })
                        .eq("id", rel.id);
                if (error) throw error;
            }
        }

        const { error } = await supabaseAdmin
            .from("family_relations")
            .upsert(
                { head_player_id: head.id, of_player_id: root.id, relation: STORED_RELATION },
                { onConflict: "head_player_id,of_player_id" }
            );
        if (error) throw error;
    }

    // Everyone whose Family tab changed. Members already under an unchanged
    // head see the newcomer too, so clear theirs as well.
    const { data: family } = await supabaseAdmin.from("family_relations").select("of_player_id").eq("head_player_id", head.id);
    for (const r of family || []) touched.add(r.of_player_id);
    await Promise.all([...touched].map(id => invalidateDashboardCache(id)));
};

/* ================= REGISTER PLAYER ================= */

// A known refusal raised inside the number's lock, answered once it is released.
const halt = (status, body) => Object.assign(new Error("refused"), { halt: true, status, body });

export const registerPlayer = async (req, res) => {
    try {
        const {
            firstName, lastName, mobile: rawMobile, email, dob: rawDob,
            apartment, street, flatBuildingWing, tshirtSize, city, state, pincode, country,
            aadhaar, schoolDetails, photos, gender
        } = req.body;

        const missing = [];
        if (!firstName) missing.push("First Name");
        if (!lastName) missing.push("Last Name");
        if (!rawMobile) missing.push("Mobile");
        if (!rawDob) missing.push("Date of Birth");
        if (!gender) missing.push("Gender");

        if (missing.length > 0) {
            return res.status(400).json({ message: `Missing required fields: ${missing.join(', ')}` });
        }
        // Stored as the bare 10 digits whatever the person typed (+91, spaces...).
        const mobile = normalizeIndianMobile(rawMobile);
        if (!mobile) return res.status(400).json({ message: INDIAN_MOBILE_MESSAGE });

        // The OTP must have been done: for this mobile (WhatsApp) or for this email. This
        // used to rest on the page's own `isVerified`, which anyone could send.
        const proven = hasVerifiedMobile(req.body.mobileVerificationToken, mobile)
            || hasVerifiedEmail(req.body.emailVerificationToken, email);
        if (!proven) {
            return res.status(403).json({
                code: "OTP_REQUIRED",
                message: "Please verify your mobile number or email with an OTP before registering.",
            });
        }

        // A real date from 1900 to today, as YYYY-MM-DD (a time part is dropped). The
        // form checks this too, but the server is what writes the account.
        const dob = validDob(String(rawDob).slice(0, 10));
        if (!dob) return res.status(400).json({ message: "Enter a valid date of birth." });

        // The signup form offers Male / Female; category eligibility matches on it.
        const normalizedGender = normalizeGender(gender);
        if (!normalizedGender) {
            return res.status(400).json({ message: "Gender must be Male or Female" });
        }

        // 1. Calculate Age
        const calculateAge = (dob) => {
            const birth = new Date(dob);
            const today = new Date();
            let age = today.getFullYear() - birth.getFullYear();
            const m = today.getMonth() - birth.getMonth();
            if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
            return age;
        };
        const age = calculateAge(dob);

        // Email is optional at every age: people joining a family's shared
        // number (parents signing up on their children's phone, say) often
        // have no inbox. When given it must still be unique (checked below).
        const normalizedEmail = email ? email.trim() : null;

        // 2. Generate Password (DDMMYYYY) and hash with bcrypt
        const [year, month, day] = dob.split("-");
        const plainPassword = `${day}${month}${year}`;
        let password;
        try {
            password = await bcrypt.hash(plainPassword, 12);
        } catch (hashErr) {
            console.error("PASSWORD HASH ERROR:", hashErr.message);
            return res.status(500).json({ message: "Failed to secure password. Please try again." });
        }

        // The same-name check and the insert run one request at a time per
        // number (as Add Family Member and the pop-up sign-up already do): a
        // double tap used to pass the check twice and create the player twice.
        let user;
        try {
            user = await withMobileLock(mobile, async () => {
                // 3. Duplicate Check (email/aadhaar are unique; a mobile already in use
                //    can be joined — any age — with a WhatsApp OTP, and makes family)
                //    Built as a list so an absent email doesn't emit `email.eq.` — an
                //    empty operand makes PostgREST reject the whole filter, which would
                //    skip duplicate detection entirely for every email-less minor.
                const duplicateFilters = [`mobile.eq.${mobile}`];
                if (normalizedEmail) duplicateFilters.push(`email.eq.${normalizedEmail}`);
                if (aadhaar) duplicateFilters.push(`aadhaar.eq.${aadhaar}`);

                const { data: duplicates } = await supabaseAdmin
                    .from("users")
                    .select("id, player_id, name, first_name, last_name, mobile, email, aadhaar, age, dob, role, created_at")
                    .or(duplicateFilters.join(','));

                // Accounts already on this number; the new account joins their family (6b).
                let mobileMatches = [];

                if (duplicates && duplicates.length > 0) {
                    // Email and aadhaar are always unique
                    const emailDup = normalizedEmail ? duplicates.find(u => u.email === normalizedEmail) : null;
                    const aadhaarDup = aadhaar ? duplicates.find(u => u.aadhaar === aadhaar) : null;
                    if (emailDup || aadhaarDup) {
                        throw halt(400, { message: "User with this Email or Aadhaar already exists." });
                    }

                    // Mobile already in use: no age limit, but the WhatsApp OTP to that
                    // number is mandatory — it is what proves the family let them in.
                    mobileMatches = duplicates.filter(u => u.mobile === mobile && u.role === 'player');
                    if (mobileMatches.length > 0 && !hasVerifiedMobile(req.body.mobileVerificationToken, mobile)) {
                        throw halt(403, {
                            code: "MOBILE_OTP_REQUIRED",
                            message: "This mobile number is already registered. Verify it with the WhatsApp OTP to join that family.",
                        });
                    }

                    // Asked only after the OTP: the number belongs to this person now, so they
                    // may hear who is on it. The same name on the same number is the same player.
                    const sameName = mobileMatches.find(u => samePlayerKey(u.mobile, nameOfPlayer(u)) === samePlayerKey(mobile, `${firstName} ${lastName}`));
                    if (sameName) {
                        throw halt(409, {
                            code: "PLAYER_ALREADY_REGISTERED",
                            message: alreadyRegisteredMessage(`${firstName} ${lastName}`, sameName),
                        });
                    }

                    // One number holds an account and four family members, at sign-up as
                    // when a member is added from the Family tab.
                    if (mobileMatches.length > MAX_FAMILY_MEMBERS) {
                        throw halt(400, { code: "FAMILY_LIMIT_REACHED", message: FAMILY_LIMIT_MESSAGE });
                    }
                }

                // 4. Upload Image (Using Unified Helper)
                let photoUrl = await uploadBase64(photos, 'player-photos', 'profiles');

                // 5. Generate Player ID
                let newPlayerId;
                try {
                    newPlayerId = await getNextPlayerId();
                } catch (idError) {
                    console.error("Player ID Generation Error:", idError);
                    throw new Error("Failed to generate Player ID.");
                }

                // 6. Insert into USERS table
                const newUserId = crypto.randomUUID();
                const { data: user, error } = await supabaseAdmin
                    .from("users")
                    .insert({
                        id: newUserId,
                        player_id: newPlayerId,
                        first_name: firstName,
                        last_name: lastName,
                        name: `${firstName} ${lastName}`.trim(),
                        email: normalizedEmail,
                        mobile,
                        dob,
                        age,
                        apartment,
                        street,
                        city,
                        state,
                        country,
                        pincode,
                        aadhaar,
                        photos: photoUrl,
                        password: password,
                        role: 'player',
                        // The proof above passed.
                        verification: 'verified',
                        gender: normalizedGender,
                        // Only sent when filled in, so a database that has not yet run
                        // add_flat_building_wing_and_tshirt_size.sql keeps registering
                        // players who leave these optional fields blank.
                        ...(cleanFlatBuildingWing(flatBuildingWing)
                            ? { flat_building_wing: cleanFlatBuildingWing(flatBuildingWing) }
                            : {}),
                        ...(cleanTshirtSize(tshirtSize)
                            ? { tshirt_size: cleanTshirtSize(tshirtSize) }
                            : {})
                    })
                    .select()
                    .maybeSingle();

                if (error) throw error;

                // 6b. Sharing a number makes family. The account is already created, so
                //     a failure here is logged rather than failing the registration.
                if (mobileMatches.length > 0) {
                    try {
                        // Still inside the number's lock, held for the whole sign-up: the
                        // number's accounts are read here, so two people signing up on it
                        // at once cannot each see a stale list and build two families.
                        const { data: onNumber, error: onNumberError } = await supabaseAdmin
                            .from("users")
                            .select("id, age, dob, role, created_at")
                            .eq("mobile", mobile)
                            .eq("role", "player");
                        if (onNumberError) throw onNumberError;
                        await joinMobileFamily(user, onNumber || []);
                    } catch (relationError) {
                        console.error("AUTO FAMILY RELATION ERROR:", relationError);
                    }
                }

                return user;
            });
        } catch (halted) {
            if (halted?.halt) return res.status(halted.status).json(halted.body);
            throw halted;
        }

        // 7. Insert School Details
        if (schoolDetails) {
            try {
                // supabase-js reports failures through `error`, not by throwing —
                // without this check a failed insert was silently lost.
                const { error: schoolError } = await supabaseAdmin.from("player_school_details").insert({
                    player_id: user.id,
                    school_name: schoolDetails.name,
                    school_address: schoolDetails.address,
                    school_city: schoolDetails.city,
                    school_pincode: schoolDetails.pincode,
                });
                if (schoolError) console.error("School Details Error:", schoolError);
            } catch (schoolEx) { console.error("School Details Error:", schoolEx); }
        }

        // 8. Generate Token
        const token = jwt.sign(
            { id: user.id, role: 'player' },
            process.env.JWT_SECRET,
            { expiresIn: "7d" }
        );

        // 10. Send Welcome Email (send the plain-text password, not the hash).
        //     Minors may have no email at all — the WhatsApp message below is
        //     their only delivery of the Player ID and password, and it goes to
        //     the parent's number, which is the intended recipient anyway.
        if (user.email) {
            try {
                await sendRegistrationSuccessEmail(user.email, {
                    name: user.name,
                    playerId: user.player_id,
                    password: plainPassword
                });
            } catch (emailErr) { console.error("Welcome Email Error:", emailErr.message); }
        }

        // 10b. Send Welcome WhatsApp (alongside email, non-blocking)
        try {
            await sendWelcomeWhatsApp(user.mobile, {
                name: user.name,
                playerId: user.player_id,
                password: plainPassword
            });
        } catch (waErr) { console.error("Welcome WhatsApp Error:", waErr.message); }

        res.json({
            success: true,
            token,
            playerId: user.player_id,
            user: {
                id: user.id,
                firstName: user.first_name,
                lastName: user.last_name,
                role: 'player',
                photos: user.photos,
                // dob + gender are needed for category eligibility. Without them
                // the client fell back to the stale `age` column and computed a
                // different birth year than the pages that read the dashboard,
                // so the same player showed Eligible on one screen and Not
                // Eligible on another. Age is derived from dob here.
                dob: user.dob,
                gender: user.gender,
                age: resolveAge(user)
            },
        });
    } catch (err) {
        console.error("REGISTER ERROR:", err);
        res.status(400).json({ message: err.message });
    }
};

/* ================= LOGIN ATTEMPT LIMITS ================= */

// A default password is the date of birth and Player IDs run in order, so an
// unlimited login is a guessing game. Wrong tries are counted per account and
// per account + address; a right password starts the count again.
const LOGIN_WINDOW_SECONDS = 10 * 60;
const LOGIN_MAX_PER_ACCOUNT_AND_IP = 10;
const LOGIN_MAX_PER_ACCOUNT = 30;

const loginKeys = (kind, identifier, req) => {
    const who = String(identifier ?? "").trim().toLowerCase().slice(0, 100);
    const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim().slice(0, 64);
    return [`login:${kind}:${who}:${ip}`, `login:${kind}:${who}`];
};

/** Counts this attempt. When over the limit, answers 429 itself and returns false. */
const allowLoginAttempt = async (keys, res) => {
    const ok = (await takeAttempt(keys[0], LOGIN_MAX_PER_ACCOUNT_AND_IP, LOGIN_WINDOW_SECONDS))
        && (await takeAttempt(keys[1], LOGIN_MAX_PER_ACCOUNT, LOGIN_WINDOW_SECONDS));
    if (ok) return true;
    const wait = Math.max(await attemptWait(keys[0]), await attemptWait(keys[1]));
    res.status(429).json({ message: `Too many sign-in attempts. Please try again in ${waitText(wait)}.` });
    return false;
};

const clearLoginAttempts = (keys) => Promise.all(keys.map((key) => clearAttempts(key)));

/* ================= LOGIN PLAYER ================= */

// A profile-selection token is only good for the few seconds it takes to tap a
// face, and on its own it grants access to nothing.
const PROFILE_SELECTION_TTL = "5m";

const playerTokenExpiresIn = () => {
    const raw = process.env.PLAYER_JWT_EXPIRES_IN;
    // Accept only simple duration strings: digits followed by s/m/h/d/w (e.g. 7d, 30m)
    if (raw && /^\d+[smhdw]$/.test(raw)) return raw;
    if (raw) console.warn(`[playerLogin] PLAYER_JWT_EXPIRES_IN "${raw}" is not a valid duration — falling back to "7d"`);
    return "7d";
};

// The signed-in payload. Shared by password login, profile selection and the
// in-app profile switch so the entry points can never drift apart.
const buildPlayerSession = (user) => ({
    success: true,
    token: jwt.sign({ id: user.id, role: 'player' }, process.env.JWT_SECRET, { expiresIn: playerTokenExpiresIn() }),
    user: {
        id: user.id,
        // The client stores this as the session's playerId; it was missing,
        // so pages reading it showed "Unknown" until the dashboard loaded.
        playerId: user.player_id,
        firstName: user.first_name,
        lastName: user.last_name,
        role: 'player',
        photos: user.photos,
        // dob + gender are needed for category eligibility. Without them
        // the client fell back to the stale `age` column and computed a
        // different birth year than the pages that read the dashboard,
        // so the same player showed Eligible on one screen and Not
        // Eligible on another. Age is derived from dob here.
        dob: user.dob,
        gender: user.gender,
        age: resolveAge(user)
    },
});

// Only what the chooser needs to draw a card. Deliberately no email, aadhaar or
// address — this list is rendered before anyone has said who they are.
const toProfileSummary = (user) => ({
    id: user.id,
    player_id: user.player_id,
    name: user.name || `${user.first_name || ""} ${user.last_name || ""}`.trim(),
    photos: user.photos,
    age: resolveAge(user),
});

// Given the accounts a password opened, add everyone in their families: every
// family member may switch to every other (utils/family.js), so the chooser
// offers the same set. The accounts the password matched come first.
//
// Errors must not be swallowed: an empty result would collapse the chooser to
// one profile, indistinguishable from "no family". Fail loudly so the client
// retries instead of hiding people.
const expandFamilyProfiles = async (matched) => {
    const byId = new Map(matched.map(u => [u.id, u]));
    for (const account of matched) {
        for (const member of await getFamilyUsers(account.id)) {
            if (!byId.has(member.id)) byId.set(member.id, member);
        }
    }
    return [...byId.values()];
};

export const loginPlayer = async (req, res) => {
    try {
        const { playerIdOrAadhaar, password } = req.body;
        if (!playerIdOrAadhaar || !password) return res.status(400).json({ message: "Missing credentials" });

        const input = playerIdOrAadhaar.toString().trim();
        const attemptKeys = loginKeys("player", input, req);
        if (!(await allowLoginAttempt(attemptKeys, res))) return;

        // Candidates are every account this identifier could refer to. Only a
        // mobile number can resolve to more than one (a parent and their minors
        // share it) — Player ID, email and aadhaar are unique, so those always
        // yield exactly one account and never raise a profile chooser.
        let candidates = [];
        let resolvedByMobile = false;

        if (input.toUpperCase().startsWith('P')) {
            const { data } = await supabaseAdmin.from("users").select("*").eq('player_id', input).maybeSingle();
            if (data) candidates = [data];
        } else if (input.includes('@')) {
            const { data } = await supabaseAdmin.from("users").select("*").eq('email', input).maybeSingle();
            if (data) candidates = [data];
        } else if (!isNaN(input)) {
            // Could be mobile or aadhaar — aadhaar is unique, so try it first.
            const { data: aadhaarUser } = await supabaseAdmin.from("users").select("*").eq('aadhaar', input).maybeSingle();
            if (aadhaarUser) {
                candidates = [aadhaarUser];
            } else {
                const { data: mobileUsers } = await supabaseAdmin.from("users").select("*").eq('mobile', input);
                if (mobileUsers && mobileUsers.length > 0) {
                    resolvedByMobile = true;
                    candidates = mobileUsers;
                }
            }
        } else {
            // Fallback: case-insensitive player_id (e.g. p1139 vs P1139) or aadhaar
            const { data } = await supabaseAdmin.from("users").select("*").or(`player_id.ilike.${input},aadhaar.eq.${input}`).maybeSingle();
            if (data) candidates = [data];
        }

        if (candidates.length === 0) return res.status(401).json({ message: "Invalid credentials" });

        const playerCandidates = candidates.filter(u => u.role === 'player');
        if (playerCandidates.length === 0) return res.status(403).json({ message: "This account is for Admins." });

        // Match the supplied password against every candidate. Each account
        // carries its own password (default: that person's DOB as DDMMYYYY), so
        // this is what decides *which* person on a shared number is signing in.
        const matched = [];
        for (const candidate of playerCandidates) {
            let isMatch = false;
            try {
                isMatch = await bcrypt.compare(password, candidate.password || "");
            } catch (compareErr) {
                // Log only the error code/type — never the message (could contain hash fragments)
                console.error("PASSWORD COMPARE ERROR [player]:", compareErr?.code || compareErr?.name || "unexpected error");
                return res.status(500).json({ message: "Login failed. Please try again." });
            }
            if (isMatch) matched.push(candidate);
        }

        if (matched.length === 0) return res.status(401).json({ message: "Invalid credentials" });
        await clearLoginAttempts(attemptKeys);

        // The profile chooser, for mobile logins only: any family member's
        // password offers the whole family, the same set they could switch to
        // once signed in (the user's decision, 26 Oct 2026).
        let profiles = matched;
        if (resolvedByMobile) {
            profiles = await expandFamilyProfiles(matched);
        }

        if (profiles.length > 1) {
            // Nothing is authenticated yet beyond "this password opened one of
            // these accounts", so the token pins the exact set — otherwise
            // /login/select-profile could be pointed at any user id at all.
            const selectionToken = jwt.sign(
                { type: 'profile_selection', ids: profiles.map(p => p.id) },
                process.env.JWT_SECRET,
                { expiresIn: PROFILE_SELECTION_TTL }
            );
            return res.json({
                success: true,
                requiresProfileSelection: true,
                selectionToken,
                profiles: profiles.map(toProfileSummary),
            });
        }

        return res.json(buildPlayerSession(profiles[0]));
    } catch (err) {
        console.error("LOGIN ERROR:", err);
        res.status(500).json({ message: err.message });
    }
};

/* ================= LOGIN — PROFILE SELECTION ================= */

// Second half of a shared-mobile login: the password already proved which
// household is signing in, this picks which member of it.
export const selectLoginProfile = async (req, res) => {
    try {
        const { selectionToken, userId } = req.body;
        if (!selectionToken || !userId) {
            return res.status(400).json({ message: "Missing profile selection" });
        }

        let decoded;
        try {
            decoded = jwt.verify(selectionToken, process.env.JWT_SECRET);
        } catch {
            return res.status(401).json({ message: "Profile selection expired. Please log in again." });
        }
        if (decoded.type !== 'profile_selection' || !Array.isArray(decoded.ids)) {
            return res.status(401).json({ message: "Invalid profile selection. Please log in again." });
        }

        // The token is the ONLY proof of authentication at this point, so the
        // chosen id has to be one the password actually unlocked. Without this
        // check the endpoint would mint a session for any user id on request.
        if (!decoded.ids.includes(userId)) {
            return res.status(403).json({ message: "That profile is not available on this login." });
        }

        const { data: user } = await supabaseAdmin.from("users").select("*").eq("id", userId).maybeSingle();
        if (!user) return res.status(404).json({ message: "Profile not found" });
        if (user.role !== 'player') return res.status(403).json({ message: "This account is for Admins." });

        res.json(buildPlayerSession(user));
    } catch (err) {
        console.error("PROFILE SELECT ERROR:", err);
        res.status(500).json({ message: "Failed to open profile" });
    }
};

/* ================= FAMILY PROFILE SWITCH ================= */

// Every profile this session may switch to: everyone in the signed-in
// player's family. Recomputed on every call, never trusted from the client, so
// adding or removing a member takes effect at once.
const loadSwitchableProfiles = (sessionUser) => getFamilyUsers(sessionUser.id);

// GET /api/auth/family-profiles
export const getSwitchableProfiles = async (req, res) => {
    try {
        const profiles = await loadSwitchableProfiles(req.user);
        res.json({
            success: true,
            currentId: req.user.id,
            profiles: profiles.map(toProfileSummary),
        });
    } catch (err) {
        console.error("FAMILY PROFILES ERROR:", err);
        res.status(500).json({ message: "Failed to load family profiles" });
    }
};

// POST /api/auth/switch-profile  { userId }
export const switchProfile = async (req, res) => {
    try {
        const { userId } = req.body || {};
        if (!userId) return res.status(400).json({ message: "Missing profile" });

        const profiles = await loadSwitchableProfiles(req.user);
        const target = profiles.find(p => p.id === userId);
        if (!target) {
            return res.status(403).json({ message: "That profile is not in your family." });
        }

        res.json(buildPlayerSession(target));
    } catch (err) {
        console.error("PROFILE SWITCH ERROR:", err);
        res.status(500).json({ message: "Failed to switch profile" });
    }
};

/* ================= ADMIN AUTH ================= */

export const registerAdmin = async (req, res) => {
    try {
        const { name, email, mobile, password } = req.body;
        if (!name || !email || !password) return res.status(400).json({ message: "Missing required fields" });

        const { data: existing } = await supabaseAdmin.from("users").select("id").eq("email", email).maybeSingle();
        if (existing) return res.status(400).json({ message: "Admin already exists." });

        const newUserId = crypto.randomUUID();
        const hashedPassword = await bcrypt.hash(password, 12);
        const { error } = await supabaseAdmin.from("users").insert({
            id: newUserId,
            name,
            email,
            mobile,
            password: hashedPassword,
            role: 'admin',
            verification: 'pending'
        });

        if (error) throw error;
        res.json({ success: true, message: "Registration successful. Wait for approval." });

    } catch (err) {
        console.error("ADMIN REGISTER ERROR:", err);
        res.status(500).json({ message: "Registration failed: " + err.message });
    }
};

// Field ceilings mirrored from the register form. The users columns are `text`,
// so without these the API is the only thing between a scripted client and a
// megabyte-long institute name sitting in the database.
const INSTITUTE_LIMITS = {
    instituteName: 100,
    email: 254,
    contactNumber: 10,
    website: 200,
    address: 250,
    password: 64,
    academyName: 100,
};
const PASSWORD_MIN_LENGTH = 6;

export const registerInstitute = async (req, res) => {
    try {
        const raw = req.body || {};

        // Trim before storing. loginInstitute resolves the account with an exact
        // `.eq("email", …)`, so an address saved with a stray leading space would
        // produce an account nobody can ever sign in to.
        const instituteName = String(raw.instituteName || "").trim();
        const email = String(raw.email || "").trim();
        const contactNumber = normalizeIndianMobile(raw.contactNumber) || "";
        const website = String(raw.website || "").trim();
        const address = String(raw.address || "").trim();
        const password = String(raw.password || "");
        // Institute head or coach. Nothing sent = institute head, as before.
        const accountType = String(raw.accountType || "institute");
        if (!ACCOUNT_TYPES.includes(accountType)) {
            return res.status(400).json({ message: "Please choose Institute Head or Coach." });
        }
        const isCoach = accountType === "coach";
        const academyName = isCoach ? String(raw.academyName || "").trim() : "";

        // Presence is checked against what was actually sent, not the stripped
        // number — otherwise a phone of "abcdefghij" strips to "" and gets
        // reported as a missing field instead of an invalid one.
        if (!instituteName || !email || !String(raw.contactNumber || "").trim() || !password) {
            return res.status(400).json({ message: `Missing required fields: ${isCoach ? "Coach" : "Institute"} Name, Email, Contact Number, or Password` });
        }

        for (const [field, max] of Object.entries(INSTITUTE_LIMITS)) {
            const value = { instituteName, email, contactNumber, website, address, password, academyName }[field];
            if (value && value.length > max) {
                return res.status(400).json({ message: `${field} must be ${max} characters or fewer.` });
            }
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ message: "Please provide a valid email address." });
        }

        if (!contactNumber) {
            return res.status(400).json({ message: INDIAN_MOBILE_MESSAGE });
        }

        // Was unchecked: registration accepted a 1-character password while
        // resetPassword demands 6, so an institute could create a credential it
        // was then forbidden from restoring.
        if (password.length < PASSWORD_MIN_LENGTH) {
            return res.status(400).json({ message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters.` });
        }

        // Check for existing user with that email
        const { data: existing, error: checkError } = await supabaseAdmin.from("users").select("id").eq("email", email).maybeSingle();

        // 503 — Supabase unreachable (outage or network issue)
        if (checkError) {
            const isNetworkError = checkError.message?.includes("fetch failed") || checkError.message?.includes("network") || checkError.code === '';
            if (isNetworkError) {
                console.error("🔴 [RegisterInstitute] Supabase connection error:", checkError.message);
                return res.status(503).json({ message: "Service temporarily unavailable. Please try again shortly." });
            }
        }

        if (existing) return res.status(400).json({ message: "An account already exists with this email." });

        let hashedPassword;
        try {
            hashedPassword = await bcrypt.hash(password, 12);
        } catch (hashErr) {
            console.error("PASSWORD HASH ERROR:", hashErr.message);
            return res.status(500).json({ message: "Failed to secure password. Please try again." });
        }
        const newUserId = crypto.randomUUID();

        // Insert new user into the database
        // Role: 'institutehead', verification: 'pending' — superadmin must approve
        const { error: insertError } = await supabaseAdmin.from("users").insert({
            id: newUserId,
            name: instituteName,
            institute_name: instituteName,
            email: email,
            mobile: contactNumber,
            website: website || null,
            password: hashedPassword,
            role: 'institutehead',
            verification: 'pending',
            apartment: address || null,
            // Sent for coaches only, so institute sign-up never depends on the
            // new columns.
            ...(isCoach ? { account_type: 'coach', academy_name: academyName || null } : {})
        });

        if (insertError) {
            if (isCoach && isMissingColumn(insertError)) {
                console.error("🔴 [RegisterInstitute] Coach columns are missing — run the migrations.");
                return res.status(503).json({ message: "Coach registration is not available yet. Please try again later." });
            }
            const isNetworkError = insertError.message?.includes("fetch failed") || insertError.message?.includes("network") || insertError.code === '';
            if (isNetworkError) {
                console.error("🔴 [RegisterInstitute] Supabase insert failed — connection error:", insertError.message);
                return res.status(503).json({ message: "Service temporarily unavailable. Please try again shortly." });
            }
            throw insertError;
        }

        res.json({ success: true, message: "Registration successful. Please wait for Superadmin approval." });

    } catch (err) {
        console.error("INSTITUTE REGISTER ERROR:", err);
        res.status(500).json({ message: "Registration failed: " + err.message });
    }
};


export const loginInstitute = async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) return res.status(400).json({ message: "Missing credentials" });
        const attemptKeys = loginKeys("institute", email, req);
        if (!(await allowLoginAttempt(attemptKeys, res))) return;

        console.log("🔍 [LoginInstitute] Attempting login for email:", email);

        const { data: user, error } = await supabaseAdmin.from("users").select("*").eq("email", email).maybeSingle();

        // 503 — Supabase connection/network failure (not a user issue)
        if (error) {
            const isNetworkError = error.message?.includes("fetch failed") || error.message?.includes("network") || error.code === '';
            if (isNetworkError) {
                console.log("🔴 [LoginInstitute] SUPABASE CONNECTION ERROR — DB unreachable:", error.message);
                return res.status(503).json({ message: "Service temporarily unavailable. Please try again shortly." });
            }
            console.log("❌ [LoginInstitute] STEP 1 FAILED — DB query error:", error.message);
            return res.status(401).json({ message: "Invalid credentials" });
        }

        // 401 — email not found in DB
        if (!user) {
            console.log("❌ [LoginInstitute] STEP 1 FAILED — No user found with email:", email);
            return res.status(401).json({ message: "This account is not registered as an institute." });
        }

        console.log("✅ [LoginInstitute] STEP 1 PASSED — User found. role:", user.role, "| verification:", user.verification);

        // 401 — role mismatch (not an institute account)
        if (user.role !== 'institutehead') {
            console.log("❌ [LoginInstitute] STEP 2 FAILED — Role mismatch. DB role is:", user.role, "| Expected: institutehead");
            return res.status(401).json({ message: "This account is not registered as an institute." });
        }

        console.log("✅ [LoginInstitute] STEP 2 PASSED — Role is institutehead");

        // Bcrypt password comparison
        let isMatch;
        try {
            isMatch = await bcrypt.compare(password, user.password);
        } catch (compareErr) {
            // Log only the error code/type — never the message (could contain hash fragments)
            console.error("PASSWORD COMPARE ERROR [institute]:", compareErr?.code || compareErr?.name || "unexpected error");
            return res.status(500).json({ message: "Login failed. Please try again." });
        }
        if (!isMatch) {
            console.log("❌ [LoginInstitute] STEP 3 FAILED — Password mismatch");
            return res.status(401).json({ message: "Invalid credentials" });
        }

        console.log("✅ [LoginInstitute] STEP 3 PASSED — Password matched");
        await clearLoginAttempts(attemptKeys);

        // 403 — account has been rejected by superadmin
        if (user.verification === 'rejected') {
            return res.status(403).json({ success: false, code: 'INSTITUTE_REJECTED', message: "Your application has been rejected." });
        }

        // ✅ Always generate token for valid credentials (pending or verified)
        // Frontend will check the 'status' field to block dashboard access if pending
        const token = jwt.sign({ id: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: "30d" });

        // Notify on verified login only
        if (user.verification === 'verified') {
            createNotification(user.id, "Welcome Back!", "Institute login successful.", "info");
        }

        console.log("✅ [LoginInstitute] LOGIN SUCCESS for:", email);

        return res.status(200).json({
            success: true,
            token,
            user: {
                id: user.id,
                instituteName: user.institute_name || user.name,
                email: user.email,
                mobile: user.mobile,
                website: user.website,
                apartment: user.apartment,
                role: user.role,
                status: user.verification,  // 'pending' | 'verified' | 'rejected'
                ...accountFields(user)
            },
        });

    } catch (err) {
        console.error("INSTITUTE LOGIN ERROR:", err);
        res.status(500).json({ message: "Server error during login" });
    }
};

export const loginAdmin = async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) return res.status(400).json({ message: "Missing credentials" });
        const attemptKeys = loginKeys("admin", email, req);
        if (!(await allowLoginAttempt(attemptKeys, res))) return;

        const { data: user, error } = await supabaseAdmin.from("users").select("*").eq("email", email).maybeSingle();

        // Reporting a DB outage as "Invalid credentials" sent admins chasing
        // their password while the real problem was an unreachable database.
        if (error) {
            console.error("ADMIN LOGIN DB ERROR:", error.message || error);
            return res.status(503).json({ message: "Database unavailable, please retry" });
        }
        if (!user) return res.status(401).json({ message: "Invalid credentials" });
        if (user.role !== 'admin' && user.role !== 'superadmin') return res.status(403).json({ message: "Access Denied." });

        // Compare password using bcrypt only.
        // If stored value is not a bcrypt hash (OAuth bootstrap account), enforce OAuth login.
        let adminPasswordMatch = false;
        try {
            adminPasswordMatch = await bcrypt.compare(password, user.password);
        } catch (compareErr) {
            console.error("ADMIN PASSWORD COMPARE ERROR:", compareErr?.message || compareErr);
            return res.status(401).json({
                message: "Password login unavailable for this account. Please sign in with Google."
            });
        }
        if (!adminPasswordMatch) return res.status(401).json({ message: "Invalid credentials" });
        await clearLoginAttempts(attemptKeys);

        // Verification Checks — block only rejected admins
        // Pending admins get a token so frontend can show PendingApproval page
        if (user.role === 'admin' && user.verification === 'rejected') {
            return res.status(403).json({ success: false, code: 'ADMIN_REJECTED', message: "Application rejected." });
        }
        if (user.role === 'admin' && user.verification === 'revoked') {
            return res.status(403).json({ success: false, code: 'ADMIN_REVOKED', message: "Your admin access has been paused. Please contact a super admin." });
        }

        // Admin tokens last 30 days for convenience (user can still logout manually)
        const token = jwt.sign({ id: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: "30d" });

        // Notification & Tracking
        const previous_login = user.last_login || null;
        const last_login = new Date().toISOString();

        await supabaseAdmin.from("users").update({
            previous_login,
            last_login
        }).eq("id", user.id);

        createNotification(user.id, "Welcome Back!", "Administrator login successful.", "info");

        res.json({
            success: true,
            token,
            user: { 
                id: user.id, 
                name: user.name, 
                email: user.email, 
                role: user.role, 
                avatar: user.photos, 
                verification: user.verification,
                last_login,
                previous_login
            },
        });

    } catch (err) {
        console.error("ADMIN LOGIN ERROR:", err);
        res.status(500).json({ message: "Server error during login" });
    }
};

export const getCurrentUser = async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ message: "No token provided" });
        const token = authHeader.split(" ")[1];
        if (!token) return res.status(401).json({ message: "No token provided" }); // Double check

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const { data: user, error } = await supabaseAdmin.from("users").select("id, name, email, role, photos, verification, last_login, previous_login, created_at").eq("id", decoded.id).maybeSingle();

        // A database failure is NOT "this user does not exist". Returning 404
        // here told the admin client the account was gone, so it wiped the
        // stored token — which is why an unreachable DB logged you out on every
        // refresh locally while QA and prod, whose DB is up, stayed signed in.
        // 503 is transient: the client keeps the session and retries.
        if (error) {
            console.error("SESSION RESTORE DB ERROR:", error.message || error);
            return res.status(503).json({ message: "Database unavailable, please retry" });
        }
        if (!user) return res.status(404).json({ message: "User not found" });

        res.json({
            success: true,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role,
                avatar: user.photos,
                verification: user.verification,
                last_login: user.last_login,
                previous_login: user.previous_login,
                created_at: user.created_at
            }
        });
    } catch (err) {
        console.error("SESSION RESTORE ERROR:", err.message);
        res.status(401).json({ message: "Invalid or expired token" });
    }
};

export const reapplyGoogleAdmin = async (req, res) => {
    const { token } = req.body;
    if (!token) return res.status(400).json({ message: "No token provided" });

    try {
        // Verify the Google ID token directly (Supabase Auth removed)
        let payload;
        try {
            const { verifyGoogleIdToken } = await import("../routes/googleSyncRoutes.js");
            payload = await verifyGoogleIdToken(token);
        } catch {
            return res.status(401).json({ message: "Invalid Google Session" });
        }
        if (!payload?.email) return res.status(401).json({ message: "Invalid Google Session" });

        const { data: user } = await supabaseAdmin.from("users").select("*").eq("email", payload.email).maybeSingle();
        if (!user) return res.status(404).json({ message: "User not found" });

        if (user.verification !== 'rejected') return res.status(400).json({ message: "Account is not in rejected state." });

        await supabaseAdmin.from("users").update({ verification: 'pending' }).eq("id", user.id);
        res.json({ success: true, message: "Re-application submitted successfully." });
    } catch (err) {
        console.error("Re-apply Error:", err);
        res.status(500).json({ message: "Server error" });
    }
};
/* ================= SIGN IN OR REGISTER BY MOBILE OTP ================= */

// The pop-up on the event page: a mobile number and a WhatsApp OTP. A number
// with accounts signs in; a new number gives a name and gets an account.

const OTP_WINDOW_SECONDS = 10 * 60;
const OTP_MAX_SENDS = 5;
// Wrong guesses per number, however many codes were requested.
const OTP_MAX_TRIES = 6;
const SIGNUP_TOKEN_TTL = "30m";
const NEW_PASSWORD_NOTE = "Your date of birth (DDMMYYYY)";

// POST /api/auth/otp/send  { mobile }
export const sendSignInOtp = async (req, res) => {
    try {
        const mobile = normalizeIndianMobile(req.body?.mobile);
        if (!mobile) return res.status(400).json({ success: false, message: INDIAN_MOBILE_MESSAGE });
        if (!(await takeAttempt(`otp-send:${mobile}`, OTP_MAX_SENDS, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many OTP requests for this number. Please try again in 10 minutes." });
        }
        const result = await sendMobileOtp(mobile);
        res.json({ success: true, sessionId: result.sessionId, message: "OTP sent on WhatsApp" });
    } catch (err) {
        console.error("SIGN IN OTP SEND ERROR:", err.message);
        res.status(500).json({ success: false, message: "Could not send the OTP. Check that this number is on WhatsApp." });
    }
};

const playersOnMobile = async (mobile) => {
    const { data, error } = await supabaseAdmin.from("users").select("*").eq("mobile", mobile).eq("role", "player");
    if (error) throw error;
    return data || [];
};

// POST /api/auth/otp/verify  { mobile, otp, sessionId }
export const verifySignInOtp = async (req, res) => {
    try {
        const mobile = normalizeIndianMobile(req.body?.mobile);
        const { otp, sessionId } = req.body || {};
        if (!mobile) return res.status(400).json({ success: false, message: INDIAN_MOBILE_MESSAGE });
        if (!otp || !mobileOtpSessionMatches(sessionId, mobile)) {
            return res.status(400).json({ success: false, message: "This OTP was not sent to that mobile number. Please request a new OTP." });
        }
        if (!(await takeAttempt(`otp-try:${mobile}`, OTP_MAX_TRIES, OTP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, message: "Too many wrong attempts. Please try again in 10 minutes." });
        }
        if (!(await verifyMobileOtp(sessionId, String(otp)))) {
            return res.status(400).json({ success: false, message: "Wrong or expired OTP." });
        }
        await clearAttempts(`otp-try:${mobile}`);

        const matched = await playersOnMobile(mobile);
        if (matched.length === 0) {
            const signupToken = jwt.sign({ type: "otp_signup", mobile }, process.env.JWT_SECRET, { expiresIn: SIGNUP_TOKEN_TTL });
            return res.json({ success: true, newPlayer: true, signupToken });
        }

        // Same set a password login on this number would offer.
        const profiles = await expandFamilyProfiles(matched);
        if (profiles.length > 1) {
            const selectionToken = jwt.sign(
                { type: 'profile_selection', ids: profiles.map(p => p.id) },
                process.env.JWT_SECRET,
                { expiresIn: PROFILE_SELECTION_TTL }
            );
            return res.json({ success: true, requiresProfileSelection: true, selectionToken, profiles: profiles.map(toProfileSummary) });
        }
        res.json(buildPlayerSession(profiles[0]));
    } catch (err) {
        console.error("SIGN IN OTP VERIFY ERROR:", err);
        res.status(500).json({ success: false, message: "Verification failed. Please try again." });
    }
};

const cleanName = (value) => String(value || "").replace(/\s+/g, " ").trim().slice(0, 60);

// POST /api/auth/otp/register  { signupToken, firstName, lastName, gender, dob }
export const registerByOtp = async (req, res) => {
    try {
        let decoded = null;
        try { decoded = jwt.verify(String(req.body?.signupToken || ""), process.env.JWT_SECRET); } catch { /* refused below */ }
        if (decoded?.type !== "otp_signup") {
            return res.status(401).json({ success: false, message: "Your verification expired. Please request a new OTP." });
        }
        const firstName = cleanName(req.body.firstName);
        const lastName = cleanName(req.body.lastName);
        if (!firstName || !lastName) return res.status(400).json({ success: false, message: "Enter your first name and last name." });
        const gender = normalizeGender(req.body.gender);
        if (!gender) return res.status(400).json({ success: false, message: "Select the player's gender." });
        const dob = validDob(req.body.dob);
        if (!dob) return res.status(400).json({ success: false, message: "Enter a valid date of birth." });
        const { mobile } = decoded;

        // Locked with the other joins on this number, so a double tap cannot
        // create two accounts.
        const user = await withMobileLock(mobile, async () => {
            if ((await playersOnMobile(mobile)).length > 0) return null;
            const playerId = await getNextPlayerId();
            const { data, error } = await supabaseAdmin
                .from("users")
                .insert({
                    id: crypto.randomUUID(),
                    player_id: playerId,
                    first_name: firstName,
                    last_name: lastName,
                    name: `${firstName} ${lastName}`,
                    mobile,
                    gender,
                    dob,
                    age: calculateAge(dob),
                    ...(await firstPassword({}, dob)),
                    role: "player",
                    // The OTP verified the number, as on the sign-up form.
                    verification: "verified",
                })
                .select()
                .maybeSingle();
            if (error) throw error;
            return data;
        });
        if (!user) return res.status(409).json({ success: false, message: "This number already has an account. Please sign in again." });

        try {
            await sendWelcomeWhatsApp(user.mobile, { name: user.name, playerId: user.player_id, password: NEW_PASSWORD_NOTE });
        } catch (waErr) { console.error("Welcome WhatsApp Error:", waErr.message); }

        res.json(buildPlayerSession(user));
    } catch (err) {
        console.error("OTP REGISTER ERROR:", err);
        res.status(500).json({ success: false, message: "Registration failed. Please try again." });
    }
};

// POST /api/auth/profile-basics  { gender?, dob? }
// Fills in gender and date of birth once. A value already on file is never
// changed here (only an admin can).
export const saveProfileBasics = async (req, res) => {
    try {
        const { data: user, error } = await supabaseAdmin.from("users").select("*").eq("id", req.user.id).maybeSingle();
        if (error) throw error;
        if (!user) return res.status(404).json({ success: false, message: "User not found" });

        const updates = {};
        const { gender, dob } = req.body || {};
        if (gender && !normalizeGender(user.gender)) {
            const value = normalizeGender(gender);
            if (!value) return res.status(400).json({ success: false, message: "Gender must be Male or Female" });
            updates.gender = value;
        }
        if (dob && !user.dob) {
            const text = validDob(dob);
            if (!text) return res.status(400).json({ success: false, message: "Enter a valid date of birth." });
            updates.dob = text;
            updates.age = calculateAge(text);
            Object.assign(updates, await firstPassword(user, text));
        }

        if (Object.keys(updates).length > 0) {
            const { error: updateError } = await supabaseAdmin.from("users").update(updates).eq("id", user.id);
            if (updateError) throw updateError;
            await logProfileChanges({ userId: user.id, before: user, updates, by: { id: user.id, role: "player" }, source: "Player: first entry" });
            const family = await getFamilyUsers(user.id);
            await Promise.all([user.id, ...family.map(f => f.id)].map(id => invalidateDashboardCache(id)));
        }
        // passwordSet: this save is what gave the account its password.
        res.json({ ...buildPlayerSession({ ...user, ...updates }), passwordSet: Boolean(updates.password) });
    } catch (err) {
        console.error("PROFILE BASICS ERROR:", err);
        res.status(500).json({ success: false, message: "Could not save. Please try again." });
    }
};
