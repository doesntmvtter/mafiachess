function createTelegramApi(token) {
    return async (method, data = {}) => {
        let response, payload;
        try {
            response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(data),
                signal: AbortSignal.timeout(method === 'getUpdates' ? 40000 : 10000)
            });
            payload = await response.json();
        } catch {
            throw new Error(`Telegram ${method} could not be reached`);
        }
        if (!response.ok || !payload.ok) {
            const error = new Error(`Telegram ${method} failed (${response.status})`);
            error.status = response.status;
            error.retryAfter = payload.parameters?.retry_after;
            error.alreadyRefunded = method === 'refundStarPayment' && /CHARGE_ALREADY_REFUNDED/.test(payload.description || '');
            throw error;
        }
        return payload.result;
    };
}

module.exports = {createTelegramApi};
