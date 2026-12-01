'use strict';

/** Voucher codes: 8 characters from an alphabet with no I, O, 0 or 1, shown as XXXX-XXXX. */
const crypto = require('crypto');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 32 symbols (same alphabet as utils/totp recovery codes)

function generateCode() {
    let s = '';
    for (let i = 0; i < 8; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
    return s;
}

/** 'ABCD2345' -> 'ABCD-2345' */
const formatCode = (code) => (typeof code === 'string' && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : String(code || ''));

/** Staff input ('abcd-2345', ' ABCD 2345 ') -> 'ABCD2345', or null when it cannot be a code. */
function normalizeCode(input) {
    if (typeof input !== 'string') return null;
    const c = input.replace(/[\s-]/g, '').toUpperCase();
    return /^[A-HJ-NP-Z2-9]{8}$/.test(c) ? c : null;
}

module.exports = { ALPHABET, generateCode, formatCode, normalizeCode };
