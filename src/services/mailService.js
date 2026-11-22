const RESEND_API_URL = 'https://api.resend.com/emails';

function getMailConfig() {
    const apiKey = (process.env.RESEND_API_KEY || '').trim();
    const from = (process.env.MAIL_FROM || '').trim();
    return {
        apiKey,
        from,
        enabled: Boolean(apiKey && from)
    };
}

async function sendVerificationCodeEmail(toEmail, code) {
    const cfg = getMailConfig();

    if (!cfg.enabled) {
        console.log(`[AUTH-OTP] Verification code for ${toEmail}: ${code} (expires in 10 minutes)`);
        return { delivered: true, provider: 'console-dev' };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
        const res = await fetch(RESEND_API_URL, {
            method: 'POST',
            signal: controller.signal,
            headers: {
                Authorization: `Bearer ${cfg.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                from: cfg.from,
                to: [toEmail],
                subject: 'Mini-PaaS — Your 6-Digit Verification Code',
                text: [
                    'Your Mini-PaaS email verification code is:',
                    '',
                    code,
                    '',
                    'This code expires in 10 minutes. If you did not request this, ignore this email.'
                ].join('\n'),
                html: `
                    <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111;">
                        <h2>Mini-PaaS Email Verification</h2>
                        <p>Use the 6-digit code below to verify your account:</p>
                        <p style="font-size:24px;font-weight:700;letter-spacing:6px;margin:16px 0;">${code}</p>
                        <p style="color:#555;font-size:13px;">This code expires in 10 minutes.</p>
                    </div>
                `
            })
        });

        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            throw new Error(`Email provider error (HTTP ${res.status}): ${errBody.slice(0, 200)}`);
        }

        return { delivered: true, provider: 'resend' };
    } finally {
        clearTimeout(timeoutId);
    }
}

module.exports = {
    sendVerificationCodeEmail
};