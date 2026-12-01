'use strict';

/**
 * Customer Follow-up slice 3: erase one contact's personal data in one restaurant (docs section 4 rule 9, D7).
 *   - FollowupContact row (name, phone, dates, user link) is DELETED. Nothing else needs the row: vouchers and
 *     outbox rows reference it by id only and every reader tolerates a missing contact.
 *   - queued outbox rows (pending / claimed / ready) are cancelled; unredeemed ('issued') vouchers are voided;
 *     redeemed vouchers stay for the books (they hold a phone HASH only, never the readable number).
 *   - ConsentState (hash + status) is removed so an erased person no longer reads as opted in.
 *   - KEPT on purpose: ConsentEvent (append-only evidence, hash-only key; the model has no 'erased' action and
 *     refuses writes), Suppression and PlatformSuppression (hash only) so a STOP still holds if the same
 *     number signs up again. The User account is never touched.
 * The contact delete is the single atomic gate: the first caller wins, a second one finds nothing (404).
 */
const FollowupContact = require('../models/followupContact');
const FollowupVoucher = require('../models/followupVoucher');
const MessageOutbox = require('../models/messageOutbox');
const ConsentState = require('../models/consentState');

const QUEUED = ['pending', 'claimed', 'ready'];

/** Returns { contactId, outboxCancelled, vouchersVoided } or null when this restaurant has no such contact. */
async function eraseContact(restaurantId, key) {
    const contact = await FollowupContact.findOneAndDelete({ restaurant: restaurantId, phoneHash: key }).select('_id phoneHash').lean();
    if (!contact) return null;
    const hash = contact.phoneHash;
    const [out, vouch] = await Promise.all([
        MessageOutbox.updateMany(
            { restaurant: restaurantId, phoneHash: hash, status: { $in: QUEUED } },
            { $set: { status: 'cancelled', skipReason: 'contact_erased' } },
        ),
        FollowupVoucher.updateMany(
            { restaurant: restaurantId, phoneHash: hash, status: 'issued' },
            { $set: { status: 'void' } },
        ),
        ConsentState.deleteMany({ restaurant: restaurantId, phoneHash: hash }),
    ]);
    return { contactId: String(contact._id), outboxCancelled: out.modifiedCount, vouchersVoided: vouch.modifiedCount };
}

module.exports = { eraseContact };
