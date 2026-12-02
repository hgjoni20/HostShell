const express = require('express');
const router = express.Router();
const { register, verifyEmail, resendCode, login, logout, me, deleteAccount } = require('../controllers/authController');

function createAuthRateLimit(maxAttempts, windowMs) {
    const hits = new Map();
    return (req, res, next) => {
        const key = req.ip || 'unknown';
        const now = Date.now();
        const record = hits.get(key);

        if (!record || now > record.resetAt) {
            hits.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }

        if (record.count >= maxAttempts) {
            return res.status(429).json({
                success: false,
                error: 'Too many authentication attempts. Please wait a few minutes.'
            });
        }

        record.count++;
        next();
    };
}

const authLimiter = createAuthRateLimit(15, 15 * 60 * 1000);
const otpLimiter = createAuthRateLimit(20, 15 * 60 * 1000);

router.post('/register', authLimiter, register);
router.post('/verify-email', otpLimiter, verifyEmail);
router.post('/resend-code', otpLimiter, resendCode);
router.post('/login', authLimiter, login);
router.post('/logout', logout);
router.get('/me', me);
router.delete('/account', authLimiter, deleteAccount);

module.exports = router;