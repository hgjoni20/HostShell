const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middlewares/authMiddleware');
const { createRateLimit } = require('../middlewares/rateLimit');
const {
    register,
    verifyEmail,
    resendCode,
    login,
    logout,
    me,
    checkUsername,
    updateProfile,
    changePassword,
    deleteAccount
} = require('../controllers/authController');

const authRateLimit = createRateLimit(15, 15 * 60 * 1000, {
    keyBy: 'ip',
    keyPrefix: 'auth',
    message: 'Too many authentication attempts. Please wait a few minutes.'
});
const otpRateLimit = createRateLimit(20, 15 * 60 * 1000, {
    keyBy: 'ip',
    keyPrefix: 'otp',
    message: 'Too many authentication attempts. Please wait a few minutes.'
});
const checkUsernameRateLimit = createRateLimit(30, 15 * 60 * 1000, {
    keyBy: 'ip',
    keyPrefix: 'check-username',
    message: 'Too many username checks. Please wait a few minutes.'
});
const accountActionRateLimit = createRateLimit(15, 15 * 60 * 1000, {
    keyPrefix: 'account',
    message: 'Too many account security requests. Please wait a few minutes.'
});

router.post('/register', authRateLimit, register);
router.post('/verify-email', otpRateLimit, verifyEmail);
router.post('/resend-code', otpRateLimit, resendCode);
router.post('/login', authRateLimit, login);
router.post('/logout', logout);
router.get('/me', me);
router.get('/check-username', checkUsernameRateLimit, checkUsername);
router.patch('/profile', requireAuth, accountActionRateLimit, updateProfile);
router.post('/change-password', requireAuth, accountActionRateLimit, changePassword);
router.delete('/account', requireAuth, accountActionRateLimit, deleteAccount);

module.exports = router;