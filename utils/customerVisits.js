'use strict';

/**
 * The one definition of a customer "visit" and of customer "spend" (owner decision, Customer Follow-up).
 *
 *   A visit is an order that is NOT cancelled, NOT a pay-first order still held until paid
 *   ('awaiting-payment') and whose paymentStatus is 'Paid'.
 *   "Total spent" is the sum of `total` over exactly those orders, so visits and spend always agree.
 *
 * Used by the CRM list, the CRM profile, the follow-up customers list and promotion getCustomerCRM.
 * Unpaid, partly paid, refunded, held and cancelled orders are neither visits nor spend.
 */
const NOT_A_VISIT_STATUSES = ['cancelled', 'awaiting-payment'];

/** Plain-object check for in-memory order documents. */
const isVisitOrder = (o) => !!o && !NOT_A_VISIT_STATUSES.includes(o.status) && o.paymentStatus === 'Paid';

/** Aggregation expression for use inside $filter / $map where the loop variable is `o`. */
const visitCond = (v = '$$o') => ({
    $and: [
        { $not: [{ $in: [`${v}.status`, NOT_A_VISIT_STATUSES] }] },
        { $eq: [`${v}.paymentStatus`, 'Paid'] },
    ],
});

/** Sum of `total` over the visit orders of an in-memory list. */
const visitSpend = (orders) => (orders || []).filter(isVisitOrder).reduce((sum, o) => sum + (o.total || 0), 0);

module.exports = { NOT_A_VISIT_STATUSES, isVisitOrder, visitCond, visitSpend };
