'use strict';

/**
 * Messaging provider registry for Customer Follow-up (docs/customer-followup.md section 5).
 *
 *   MessagingProvider {
 *     name, channels, capabilities { needsTemplateApproval, maxPerSecond }
 *     send({ to, channel, template, variables, idempotencyKey, meta })
 *         -> { ok, status, providerMessageId, retryable, errorCode, costUnits }   // never throws
 *     submitTemplate(template)  -> { ok, providerTemplateId, status }
 *     getTemplateStatus(id)     -> { status }
 *     verifyInbound(request)    -> { ok, from, text } | { ok: false }
 *   }
 *
 * Chosen by FollowupConfig.mode: 'whatsapp_link' (default) has NO provider (the owner taps a wa.me link,
 * the platform sends nothing); 'mock' is the in-process provider (no network); 'whatsapp' sends through the
 * restaurant's own WhatsApp Business Cloud API (utils/messaging/whatsapp.js). 'sms' is a placeholder that
 * fails permanently with NOT_INTEGRATED (rule 12).
 */
const mock = require('./mock');
const whatsapp = require('./whatsapp');
const sms = require('./sms');

const PROVIDERS = Object.freeze({ mock, whatsapp, sms });
/** Outbox channels that are sent by the worker (everything except the wa.me link). */
const PROVIDER_CHANNELS = Object.freeze(Object.keys(PROVIDERS));
/** FollowupConfig.mode values the owner may choose. */
const MODES = Object.freeze(['whatsapp_link', 'mock', 'whatsapp']);

const isProviderChannel = (channel) => PROVIDER_CHANNELS.includes(channel);

/** The provider for an outbox channel, or null for 'whatsapp_link' / unknown. */
const getProvider = (channel) => (isProviderChannel(channel) ? PROVIDERS[channel] : null);

/** The provider for a FollowupConfig.mode: null in wa.me mode. */
const forMode = (mode) => getProvider(mode);

module.exports = { PROVIDERS, PROVIDER_CHANNELS, MODES, isProviderChannel, getProvider, forMode };
