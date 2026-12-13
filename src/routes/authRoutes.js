const express = require('express');
const router = express.Router();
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
    message: 'Too many authentication attempts. Please wait a few minutes.'
});
const otpRateLimit = createRateLimit(20, 15 * 60 * 1000, {
    message: 'Too many authentication attempts. Please wait a few minutes.'
});

router.post('/register', authRateLimit, register);
router.post('/verify-email', otpRateLimit, verifyEmail);
router.post('/resend-code', otpRateLimit, resendCode);
router.post('/login', authRateLimit, login);
router.post('/logout', logout);
router.get('/me', me);
router.get('/check-username', authRateLimit, checkUsername);
router.patch('/profile', authRateLimit, updateProfile);
router.post('/change-password', authRateLimit, changePassword);
router.delete('/account', authRateLimit, deleteAccount);

module.exports = router;