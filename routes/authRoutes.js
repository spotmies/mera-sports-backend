import express from "express";
import { getInvitePublic, acceptInvite } from "../controllers/adminAccessController.js";
import {
    checkUserConflict,
    getCurrentUser,
    getSwitchableProfiles,
    loginAdmin,
    loginPlayer,
    reapplyGoogleAdmin,
    selectLoginProfile,
    switchProfile,
    registerAdmin,
    registerPlayer,
    sendMobileRegistrationOtp,
    sendRegistrationOtp,
    sendVerificationOtp,
    verifyMobileRegistrationOtp,
    verifyRegistrationOtp,
    verifyVerificationOtp,
    registerInstitute,
    loginInstitute,
    resetPassword,
    sendForgotPasswordOtp,
    sendInstituteForgotPasswordOtp,
    verifyForgotPasswordOtp,
    registerByOtp,
    saveProfileBasics,
    sendSignInOtp,
    verifySignInOtp
} from "../controllers/authController.js";
import { verifyPlayer } from "../middleware/rbacMiddleware.js";

const router = express.Router();

/* ================= SECURITY VERIFICATION ================= */
router.post("/send-verification-otp", sendVerificationOtp);
router.post("/verify-verification-otp", verifyVerificationOtp);

/* ================= OTP ROUTES (REGISTRATION) ================= */
router.post("/send-otp", sendRegistrationOtp);
router.post("/verify-otp", verifyRegistrationOtp);
router.post("/send-mobile-otp", sendMobileRegistrationOtp);
router.post("/verify-mobile-otp", verifyMobileRegistrationOtp);

/* ================= CHECK CONFLICT ================= */
router.post("/check-conflict", checkUserConflict);

/* ================= FORGOT PASSWORD ================= */
router.post("/forgot-password/send-otp", sendForgotPasswordOtp);
router.post("/forgot-password/verify-otp", verifyForgotPasswordOtp);
router.post("/forgot-password/reset", resetPassword);

// Institute step 1. Steps 2 and 3 reuse the two shared endpoints above with
// method: 'email' — see sendInstituteForgotPasswordOtp for why that is safe.
router.post("/institute/forgot-password/send-otp", sendInstituteForgotPasswordOtp);

/* ================= PLAYER AUTH ================= */
router.post("/register-player", registerPlayer);
router.post("/login", loginPlayer);
// Second leg of a shared-mobile login: exchange the selection token for a session.
router.post("/login/select-profile", selectLoginProfile);
// In-app family switch: the profiles this session may open, and opening one.
router.get("/family-profiles", verifyPlayer, getSwitchableProfiles);
router.post("/switch-profile", verifyPlayer, switchProfile);

/* ================= SIGN IN OR REGISTER BY MOBILE OTP ================= */
router.post("/otp/send", sendSignInOtp);
router.post("/otp/verify", verifySignInOtp);
router.post("/otp/register", registerByOtp);
router.post("/profile-basics", verifyPlayer, saveProfileBasics);

/* ================= ADMIN AUTH ================= */
router.post("/register-admin", registerAdmin);
router.post("/login-admin", loginAdmin);
router.get("/admin-invite/:token", getInvitePublic);
router.post("/accept-admin-invite", acceptInvite);
router.post("/reapply-google-admin", reapplyGoogleAdmin);

/* ================= INSTITUTE HEAD AUTH ================= */
router.post("/register-institute", registerInstitute);
router.post("/login-institute", loginInstitute);

/* ================= SESSION ================= */
router.get("/me", getCurrentUser);

export default router;