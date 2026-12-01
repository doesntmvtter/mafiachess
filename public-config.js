function httpsLink(value) {
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
    } catch {}
    return null;
}

function vpnReferralLink(env) {
    return httpsLink(env.VPN_REFERRAL_URL ?? 'https://t.me/RaketaVPN_bot?start=9212370236');
}

const roomNumberRanges = Object.freeze({
    max_players: [4, 14], mafia_count: [1, 2], doctor: [0, 2], suspicion: [0, 5],
    move_type: [1, 6], move_range: [1, 8], action_type: [1, 6], action_range: [1, 8],
    danger_zone_type: [1, 6], danger_zone_range: [1, 5], choice_time: [15, 120],
    discussion_time: [45, 360], round_limit: [0, 30]
});

const minimumPlayersByMafia = Object.freeze({1: 4, 2: 5});

module.exports = {httpsLink, vpnReferralLink, roomNumberRanges, minimumPlayersByMafia};

