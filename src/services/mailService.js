const RESEND_API_URL = 'https://api.resend.com/emails';

let customMailTransport = null;

function getMailConfig(env = process.env) {
    const apiKey = typeof env.RESEND_API_KEY === 'string' ? env.RESEND_API_KEY.trim() : '';
    const from = typeof env.MAIL_FROM === 'string' ? env.MAIL_FROM.trim() : '';
    return {
        apiKey,
        from,
        enabled: Boolean(apiKey && from)
    };
}

function isMailConfigured(env = process.env) {
    return typeof customMailTransport === 'function' || getMailConfig(env).enabled;
}

function setMailTransport(transportFn) {
    if (transportFn !== null && typeof transportFn !== 'function') {
        throw new TypeError('Mail transport must be a function or null.');
    }
    customMailTransport = transportFn;
}

function resetMailTransport() {
    customMailTransport = null;
}

function createMailNotConfiguredError() {
    const err = new Error('Email delivery is not configured. Set RESEND_API_KEY and MAIL_FROM.');
    err.code = 'MAIL_NOT_CONFIGURED';
    err.status = 503;
    err.statusCode = 503;
    return err;
}

async function sendVerificationCodeEmail(toEmail, code, options = {}) {
    const recipient = String(toEmail || '').trim();
    const safeCode = String(code || '').trim();

    if (typeof options.transport === 'function') {
        return options.transport({ to: recipient, code: safeCode });
    }

    if (typeof customMailTransport === 'function') {
        return customMailTransport({ to: recipient, code: safeCode });
    }

    const cfg = getMailConfig(options.env || process.env);

    if (!cfg.enabled) {
        console.warn('[MAIL] Verification email blocked: RESEND_API_KEY or MAIL_FROM is not configured.');
        throw createMailNotConfiguredError();
    }

    const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
        const res = await fetchImpl(RESEND_API_URL, {
            method: 'POST',
            signal: controller.signal,
            headers: {
                Authorization: `Bearer ${cfg.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                from: cfg.from,
                to: [recipient],
                subject: 'HostShell — Your 6-Digit Verification Code',
                text: [
                    'Your HostShell email verification code is:',
                    '',
                    safeCode,
                    '',
                    'This code expires in 10 minutes. If you did not request this, ignore this email.'
                ].join('\n'),
                html: `
    <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111;">
        <h2>HostShell Email Verification</h2>
        <p>Use the 6-digit code below to verify your account:</p>
        <p style="font-size:24px;font-weight:700;letter-spacing:6px;margin:16px 0;">${safeCode}</p>
        <p style="color:#555;font-size:13px;">This code expires in 10 minutes.</p>
    </div>
`
            })
        });

        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            const err = new Error(`Email provider error (HTTP ${res.status}): ${errBody.slice(0, 200)}`);
            err.code = 'MAIL_PROVIDER_ERROR';
            err.status = 502;
            err.statusCode = 502;
            throw err;
        }

        return { delivered: true, provider: 'resend' };
    } finally {
        clearTimeout(timeoutId);
    }
}

module.exports = {
    getMailConfig,
    isMailConfigured,
    setMailTransport,
    resetMailTransport,
    sendVerificationCodeEmail
};