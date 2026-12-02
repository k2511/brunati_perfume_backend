const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../../models/User");
const sendEmail = require("../../utils/emailService");

const COOKIE_OPTIONS = {
    httpOnly: true,                                     // JS cannot read the cookie
    secure: process.env.NODE_ENV === "production",      // HTTPS only in prod
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax", // Cross-site support if needed
    maxAge: 12 * 60 * 60 * 1000,                        // 12 hours
    path: "/",                                          // Available across all routes
};

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes

const isStrongPassword = (pw) =>
    typeof pw === "string" && pw.length >= 8 && /[A-Za-z]/.test(pw) && /\d/.test(pw);

const signAdminToken = (user) =>
    jwt.sign(
        {
            id: user._id,
            isAdmin: true,
            tokenVersion: user.adminTokenVersion || 1,
        },
        process.env.JWT_SECRET,
        { expiresIn: "12h" }
    );

const sendSecurityAlert = async (email, subject, headline, bodyText) => {
    try {
        if (!email || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
        await sendEmail({
            email,
            subject,
            message: `${headline}\n\n${bodyText}`,
            html: `
                <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px 24px; border: 1px solid #e5e7eb; background: #ffffff;">
                    <p style="font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: #6e6e73; margin: 0 0 8px;">Brunati · Security Alert</p>
                    <h2 style="margin: 0 0 14px; font-size: 18px; color: #111827;">${headline}</h2>
                    <p style="font-size: 14px; color: #374151; line-height: 1.6; margin: 0;">${bodyText}</p>
                </div>
            `,
        });
    } catch (err) {
        console.error("Admin security alert email failed:", err.message);
    }
};

/**
 * POST /api/v1/admin/login
 * Body: { email, password }
 * Returns admin user info + sets httpOnly JWT cookie.
 */
exports.adminLogin = async (req, res) => {
    try {
        const { email, password } = req.body;

        // 1. Validate input presence strictly
        if (
            !email ||
            typeof email !== "string" ||
            !email.trim() ||
            !password ||
            typeof password !== "string" ||
            password.length === 0 ||
            !password.trim()
        ) {
            return res.status(400).json({
                status: false,
                message: "Email and password are required",
                data: null,
            });
        }

        // 2. Find user by email (case-insensitive and trimmed)
        const emailLower = email.toLowerCase().trim();
        const user = await User.findOne({ email: emailLower });
        
        // 3. Gate: must exist, must be admin, must have a hashed password set
        if (!user || !user.isAdmin) {
            return res.status(401).json({ status: false, message: "Invalid email or password", data: null });
        }

        if (!user.password || typeof user.password !== "string" || !user.password.startsWith("$2")) {
            return res.status(401).json({ status: false, message: "Account password is not configured. Reset password via email verification.", data: null });
        }

        // Check brute-force lockout
        if (user.adminLockUntil && new Date(user.adminLockUntil).getTime() > Date.now()) {
            const minsLeft = Math.ceil((new Date(user.adminLockUntil).getTime() - Date.now()) / 60000);
            return res.status(429).json({
                status: false,
                message: `Too many failed attempts. Login locked for ${minsLeft} minute(s). Use Forgot Password via email OTP to unlock.`,
                data: null,
            });
        }

        // 4. Verify password (bcrypt)
        const isMatch = await user.matchPassword(password);
        if (!isMatch) {
            const attempts = (user.adminFailedLoginAttempts || 0) + 1;
            user.adminFailedLoginAttempts = attempts;
            if (attempts >= MAX_FAILED_ATTEMPTS) {
                user.adminLockUntil = new Date(Date.now() + LOCK_DURATION_MS);
                await user.save();
                sendSecurityAlert(
                    user.email,
                    "Brunati Admin — Failed Login Lockout Alert",
                    "Multiple Failed Admin Login Attempts",
                    `There were ${attempts} failed login attempts on your Brunati Admin panel (${user.email}) at ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST. Admin login has been temporarily locked for 15 minutes.`
                );
                return res.status(429).json({
                    status: false,
                    message: "Too many failed attempts. Admin login locked for 15 minutes.",
                    data: null,
                });
            }
            await user.save();
            return res.status(401).json({
                status: false,
                message: "Invalid email or password",
                data: null,
            });
        }

        // Reset failed attempts on valid login
        if (user.adminFailedLoginAttempts || user.adminLockUntil) {
            user.adminFailedLoginAttempts = 0;
            user.adminLockUntil = undefined;
            await user.save();
        }

        // 5. Sign JWT with tokenVersion
        const token = signAdminToken(user);

        // 6. Set httpOnly cookie (same pattern as adminMiddleware expects)
        res.cookie("adminToken", token, COOKIE_OPTIONS);

        // Notify owner in background on every admin login
        const reqIp = req.headers["x-forwarded-for"] || req.ip || "Unknown IP";
        sendSecurityAlert(
            user.email,
            "Brunati Admin — New Sign-In Detected",
            "Admin Panel Sign-In Alert",
            `A sign-in to your Brunati Admin panel occurred on ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST from IP: ${reqIp}. If this was not you, reset your password immediately.`
        );

        // 7. Return safe user payload (no password)
        return res.status(200).json({
            status: true,
            message: "Login successful",
            data: {
                id:      user._id,
                name:    user.name,
                email:   user.email,
                phone:   user.phone,
                isAdmin: user.isAdmin,
                token:   token,
            },
        });

    } catch (error) {
        return res.status(500).json({
            status: false,
            message: error.message,
            data: null,
        });
    }
};

/**
 * GET /api/v1/admin/check-auth
 * Returns user info if token is valid (requires adminMiddleware).
 */
exports.checkAuth = async (req, res) => {
    // req.user is already populated by adminMiddleware if the token is valid
    return res.status(200).json({
        status: true,
        isLoggedIn: true,
        data: {
            id:      req.user._id,
            name:    req.user.name,
            email:   req.user.email,
            phone:   req.user.phone,
            isAdmin: req.user.isAdmin,
        },
    });
};

/**
 * PUT /api/v1/admin/profile
 * Updates the admin's database profile (name, phone, password).
 */
exports.updateAdminProfile = async (req, res) => {
    try {
        const { name, phone, currentPass, newPass } = req.body;
        const user = await User.findById(req.user._id);

        if (!user || !user.isAdmin) {
            return res.status(401).json({ status: false, message: "Unauthorized", data: null });
        }

        if (name) user.name = name;
        if (phone !== undefined) user.phone = phone;

        let rotatedToken = null;
        if (newPass) {
            if (!currentPass || !(await user.matchPassword(currentPass))) {
                return res.status(401).json({
                    status: false,
                    message: "Current password is required and must be correct to set a new password",
                    data: null
                });
            }
            if (!isStrongPassword(newPass)) {
                return res.status(400).json({
                    status: false,
                    message: "New password must be at least 8 characters and include both letters and numbers",
                    data: null
                });
            }
            user.password = newPass;
            user.adminTokenVersion = (user.adminTokenVersion || 1) + 1;
            user.adminPasswordChangedAt = new Date();
        }

        await user.save();

        if (newPass) {
            rotatedToken = signAdminToken(user);
            res.cookie("adminToken", rotatedToken, COOKIE_OPTIONS);
            sendSecurityAlert(
                user.email,
                "Brunati Admin — Password Changed",
                "Admin Password Updated",
                `Your Brunati Admin password was changed from Profile Settings on ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST. All other active admin sessions were logged out.`
            );
        }

        return res.status(200).json({
            status: true,
            message: newPass ? "Profile and password updated. Other sessions logged out." : "Profile updated successfully",
            data: {
                id:      user._id,
                name:    user.name,
                email:   user.email,
                phone:   user.phone,
                isAdmin: user.isAdmin,
                ...(rotatedToken ? { token: rotatedToken } : {}),
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

/**
 * POST /api/v1/admin/forgot-password/send-otp
 * Body: { email }
 * Sends a 6-digit email verification code to the registered admin email.
 */
exports.sendAdminForgotPasswordOtp = async (req, res) => {
    try {
        const { email } = req.body;

        if (!email || typeof email !== "string" || !email.trim()) {
            return res.status(400).json({ status: false, message: "Registered admin email is required", data: null });
        }

        const emailLower = email.toLowerCase().trim();
        const user = await User.findOne({ email: emailLower });

        if (!user || !user.isAdmin) {
            return res.status(404).json({ status: false, message: "No admin account found with this email", data: null });
        }

        // Rate limit OTP requests (30 seconds cooldown)
        if (user.adminResetOtpSentAt) {
            const secondsElapsed = (Date.now() - new Date(user.adminResetOtpSentAt).getTime()) / 1000;
            if (secondsElapsed < 30) {
                return res.status(429).json({
                    status: false,
                    message: `Please wait ${Math.ceil(30 - secondsElapsed)} seconds before requesting another code`,
                    data: null
                });
            }
        }

        if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
            return res.status(500).json({
                status: false,
                message: "Email service is not configured on the server",
                data: null
            });
        }

        const plainOtp = crypto.randomInt(100000, 1000000).toString();
        const otpHash = await bcrypt.hash(plainOtp, 10);
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        user.adminResetOtpHash = otpHash;
        user.adminResetOtpExpires = expiresAt;
        user.adminResetOtpAttempts = 0;
        user.adminResetOtpSentAt = new Date();
        await user.save();

        const htmlContent = `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 24px; border: 1px solid #e5e7eb; background: #ffffff;">
                <p style="font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: #6e6e73; margin: 0 0 8px;">Brunati · Admin Security</p>
                <h2 style="margin: 0 0 16px; font-size: 20px; color: #111827;">Admin Password Reset Code</h2>
                <p style="font-size: 14px; color: #374151; line-height: 1.6; margin: 0 0 24px;">
                    We received a request to reset the password for your Brunati Admin account (<strong>${user.email}</strong>).
                    Enter the verification code below to set a new password:
                </p>
                <div style="background: #f9fafb; border: 1px solid #111827; padding: 18px; text-align: center; margin-bottom: 24px;">
                    <span style="font-size: 28px; font-weight: 700; letter-spacing: 8px; color: #111827;">${plainOtp}</span>
                </div>
                <p style="font-size: 12px; color: #6b7280; line-height: 1.6; margin: 0;">
                    This code expires in <strong>10 minutes</strong>. Do not share this code with anyone.
                    If you did not request a password reset, you can safely ignore this email.
                </p>
            </div>
        `;

        try {
            const info = await sendEmail({
                email: user.email,
                subject: "Brunati Admin — Password Reset Verification Code",
                message: `Your Brunati Admin password reset code is: ${plainOtp}. It expires in 10 minutes.`,
                html: htmlContent
            });

            if (!info) {
                throw new Error("Email service did not confirm delivery");
            }
        } catch (mailError) {
            user.adminResetOtpHash = undefined;
            user.adminResetOtpExpires = undefined;
            user.adminResetOtpAttempts = 0;
            user.adminResetOtpSentAt = undefined;
            await user.save();

            return res.status(500).json({
                status: false,
                message: "Failed to send verification email. Please try again shortly.",
                data: null
            });
        }

        return res.status(200).json({
            status: true,
            message: "Verification code sent to your registered email address",
            data: null
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

/**
 * POST /api/v1/admin/forgot-password/reset (and /forgot-password)
 * Body: { email, otp, newPassword }
 * Verifies email OTP before resetting admin password.
 */
exports.adminForgotPassword = async (req, res) => {
    try {
        const { email, otp, newPassword } = req.body;

        if (!email || typeof email !== "string" || !email.trim()) {
            return res.status(400).json({ status: false, message: "Registered email is required", data: null });
        }

        if (!otp || typeof otp !== "string" || !otp.trim()) {
            return res.status(400).json({ status: false, message: "Email verification code (OTP) is required", data: null });
        }

        if (!isStrongPassword(newPassword)) {
            return res.status(400).json({
                status: false,
                message: "New password must be at least 8 characters and include both letters and numbers",
                data: null
            });
        }

        const emailLower = email.toLowerCase().trim();
        const user = await User.findOne({ email: emailLower });

        if (!user || !user.isAdmin) {
            return res.status(404).json({ status: false, message: "No admin account found with this email", data: null });
        }

        if (!user.adminResetOtpHash || !user.adminResetOtpExpires) {
            return res.status(400).json({
                status: false,
                message: "No active reset request found. Please request a verification code first.",
                data: null
            });
        }

        if (Date.now() > new Date(user.adminResetOtpExpires).getTime()) {
            user.adminResetOtpHash = undefined;
            user.adminResetOtpExpires = undefined;
            user.adminResetOtpAttempts = 0;
            await user.save();
            return res.status(400).json({
                status: false,
                message: "Verification code has expired. Please request a new code.",
                data: null
            });
        }

        if ((user.adminResetOtpAttempts || 0) >= 5) {
            user.adminResetOtpHash = undefined;
            user.adminResetOtpExpires = undefined;
            user.adminResetOtpAttempts = 0;
            await user.save();
            return res.status(429).json({
                status: false,
                message: "Too many incorrect attempts. Please request a new verification code.",
                data: null
            });
        }

        const isOtpValid = await bcrypt.compare(otp.trim(), user.adminResetOtpHash);
        if (!isOtpValid) {
            user.adminResetOtpAttempts = (user.adminResetOtpAttempts || 0) + 1;
            await user.save();
            return res.status(400).json({
                status: false,
                message: "Invalid verification code",
                data: null
            });
        }

        user.password = newPassword;
        user.adminTokenVersion = (user.adminTokenVersion || 1) + 1;
        user.adminPasswordChangedAt = new Date();
        user.adminFailedLoginAttempts = 0;
        user.adminLockUntil = undefined;
        user.adminResetOtpHash = undefined;
        user.adminResetOtpExpires = undefined;
        user.adminResetOtpAttempts = 0;
        user.adminResetOtpSentAt = undefined;
        await user.save();

        // Clear any existing session cookie so admin must sign in with the new password
        const { maxAge, ...clearOptions } = COOKIE_OPTIONS;
        res.clearCookie("adminToken", clearOptions);

        sendSecurityAlert(
            user.email,
            "Brunati Admin — Password Reset Completed",
            "Admin Password Was Reset",
            `Your Brunati Admin password was successfully reset via email OTP on ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST. All previous admin sessions have been logged out.`
        );

        return res.status(200).json({
            status: true,
            message: "Password verified and updated. Please sign in with your new password.",
            data: null
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

/**
 * POST /api/v1/admin/logout
 * Clears the httpOnly cookie.
 */
exports.adminLogout = (req, res) => {
    const { maxAge, ...clearOptions } = COOKIE_OPTIONS;
    res.clearCookie("adminToken", clearOptions);
    return res.status(200).json({ status: true, message: "Logged out", data: null });
};

/**
 * POST /api/v1/admin/logout-all
 * Revokes all active admin sessions across all devices and clears current cookie.
 */
exports.logoutAllAdminSessions = async (req, res) => {
    try {
        await User.findByIdAndUpdate(req.user._id, {
            $inc: { adminTokenVersion: 1 },
            $set: { adminPasswordChangedAt: new Date() }
        });

        const { maxAge, ...clearOptions } = COOKIE_OPTIONS;
        res.clearCookie("adminToken", clearOptions);

        return res.status(200).json({
            status: true,
            message: "All admin sessions have been logged out",
            data: null
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

