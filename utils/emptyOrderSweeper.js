// Scheduled sweeper — cancels "orphan empty" orders and frees the
// tables they were locking.
//
// Why this exists:
//   An Order document can legitimately exist with an empty items[]
//   array for a brief window — the waiter/admin UI creates the shell
//   before the first KOT is sent, and the customer QR flow creates it
//   on scan. Normally the next save fills items[]. But if the flow is
//   abandoned (browser closed, navigation, dropped network) the order
//   stays `status: 'new' | 'preparing'` with items=[] forever, AND
//   table.activeOrder still points at it — so the table is stuck
//   "occupied" with a ₹0 bill indefinitely.
//
//   Unlike the takeaway stale sweeper (observe-only — paid orders
//   need human review before refund), empty-cart orders have zero
//   customer money on them, so auto-cancelling is safe.
//
// Scope: cancel the order + free its table (or unmerge the whole
// group). Never touches orders with items, with any payment captured,
// or that have already been cancelled.
//
// Disabled via EMPTY_ORDER_SWEEP_DISABLED=true for external-cron
// deployments.

const Order = require('../models/order');
const Table = require('../models/table');
const logger = require('./logger');
const { getIO } = require('./socket');
const { releaseTableIfSettled } = require('./tableOccupancy');
const { runWithoutContext } = require('./requestContext');
const { scanOrderWindowMinutes } = require('./scanOrderWindow');

// Accepts a Restaurant doc, an ObjectId, or an id string; null = all tenants.
function restaurantIdOf(restaurant) {
    if (!restaurant) return null;
    return restaurant._id || restaurant;
}

// Default: 30 min grace. Long enough that a real customer mid-order
// (browsing menu, picking add-ons, adding items slowly) isn't hit,
// short enough that a stuck table gets unstuck within one shift.
const GRACE_MINUTES_DEFAULT = 30;
// How often the check runs. Cheap (partial indexed filter). Every minute so a
// table held only by a QR scan is released within about a minute of the scan
// order window (5 min) rather than minutes later.
const SWEEP_INTERVAL_MINUTES_DEFAULT = 1;

/**
 * @param {object} [opts]
 * @param {object|string} [opts.restaurant] limit the sweep to one tenant
 *   (tenant-admin "run now"). Omitted = every tenant (scheduled job).
 */
async function runEmptyOrderSweep({ restaurant } = {}) {
    const restaurantId = restaurantIdOf(restaurant);
    const tenantScope = restaurantId ? { restaurant: restaurantId } : {};
    const graceMinutes = Number(process.env.EMPTY_ORDER_GRACE_MINUTES) || GRACE_MINUTES_DEFAULT;
    const cutoff = new Date(Date.now() - graceMinutes * 60 * 1000);

    let cancelled = 0;
    let freedTables = 0;

    try {
        // Only sweep orders where nothing else in the system is going
        // to close them naturally: empty cart, still in an open status,
        // no payment taken, untouched for the grace window.
        const orphans = await Order.find({
            ...tenantScope,
            'items.0': { $exists: false },
            status: { $in: ['new', 'preparing', 'ready'] },
            paymentStatus: 'Pending',
            updatedAt: { $lt: cutoff },
        }).select('_id orderId restaurant branch table type updatedAt');

        // Don't early-return on empty orphans: we still need to run
        // the ghost-table pass below (occupied tables with no activeOrder).

        for (const order of orphans) {
            try {
                // Mark cancelled with structured audit fields so
                // reports can distinguish system cleanups from real
                // walkouts / customer cancels. An empty cart means
                // no customer money was ever on this row.
                await Order.updateOne(
                    { _id: order._id, status: { $ne: 'cancelled' } },
                    {
                        $set: {
                            status: 'cancelled',
                            cancelReason: 'auto-sweeper',
                            cancelReasonNote: 'Empty-order sweeper: untouched past grace window',
                            cancelledAt: new Date(),
                            // cancelledBy left null — this is a system action.
                        },
                    }
                );
                cancelled += 1;

                // Free the table (or unmerge its group) — but only if
                // the table still points AT THIS order. If the admin
                // already manually reset the table and a new order is
                // now attached, we leave it alone.
                if (order.table) {
                    const table = await Table.findOne({
                        _id: order.table,
                        activeOrder: order._id,
                    }).select('_id branch');

                    if (table) {
                        // Same table-status rule as every settle / cancel
                        // path: free (and emit table:updated) only when no
                        // other order on the table is still unpaid —
                        // otherwise activeOrder is repointed to it.
                        const { freedIds } = await releaseTableIfSettled(
                            order,
                            { restaurant: order.restaurant },
                            { branch: order.branch || null, restaurant: order.restaurant }
                        );
                        freedTables += freedIds.length;

                        try {
                            const io = getIO();
                            for (const id of freedIds) {
                                // Kick the customer-side guest session: any
                                // browser in the `table:<id>` socket room
                                // (guest who scanned the QR) gets this event
                                // and runs exitGuestMode.
                                io.to(`table:${id}`).emit('session:ended', {
                                    tableId: String(id),
                                    reason: 'inactivity',
                                    graceMinutes,
                                });
                            }
                        } catch { /* socket best-effort */ }
                    }
                }
            } catch (err) {
                logger.error('Empty order cleanup failed for one order', {
                    orderId: order.orderId,
                    error: err.message,
                });
            }
        }

        // ── Second pass: tables that are 'occupied' but have NO
        //    activeOrder at all. This is the pure-QR-scan case —
        //    table.status was flipped to 'occupied' on the first scan
        //    (see tableController.getTableByToken) but no order doc
        //    was ever created. Without this sweep, such tables stay
        //    red on the dashboard indefinitely.
        //
        //    We use `updatedAt` on the table itself as the grace
        //    anchor — it was last touched when QR-scan flipped the
        //    status, so if nothing has happened since then it's safe
        //    to free.
        let freedGhostTables = 0;
        try {
            // A table held ONLY by a QR scan (seats on it, none seen within the
            // scan order window, no order) is released as soon as that window
            // has passed (utils/scanOrderWindow) - the diner is signed out by
            // the same event. A table with no seats (staff seated a walk-in
            // by hand) keeps the longer `graceMinutes` rule above.
            const scanWindowMin = scanOrderWindowMinutes();
            const scanCutoff = new Date(Date.now() - scanWindowMin * 60 * 1000);
            const ghostTables = await Table.find({
                ...tenantScope,
                status: 'occupied',
                $and: [
                    { $or: [{ activeOrder: null }, { activeOrder: { $exists: false } }] },
                    {
                        $or: [
                            { updatedAt: { $lt: cutoff } },
                            {
                                'seats.0': { $exists: true },
                                seats: { $not: { $elemMatch: { lastSeenAt: { $gte: scanCutoff } } } },
                            },
                        ],
                    },
                ],
            }).select('_id branch restaurant +seats');

            for (const t of ghostTables) {
                try {
                    // No activeOrder, but never free a table that still
                    // has an unpaid order on it (releaseTableIfSettled).
                    // Every seat past the scan window = nobody here committed to
                    // ordering. releaseTableIfSettled would otherwise keep the
                    // table for a "live" seat (seen within the 30 min idle
                    // window), so force it for this case only.
                    const seats = Array.isArray(t.seats) ? t.seats : [];
                    const scanOnlyAndStale = seats.length > 0
                        && seats.every((s) => !s.lastSeenAt || new Date(s.lastSeenAt) < scanCutoff);
                    const { freedIds } = await releaseTableIfSettled(
                        t._id,
                        { restaurant: t.restaurant },
                        { branch: t.branch || null, restaurant: t.restaurant, force: scanOnlyAndStale }
                    );
                    freedGhostTables += freedIds.length;

                    try {
                        const io = getIO();
                        for (const id of freedIds) {
                            io.to(`table:${id}`).emit('session:ended', {
                                tableId: String(id),
                                reason: 'inactivity',
                                graceMinutes: (t.seats && t.seats.length) ? scanWindowMin : graceMinutes,
                            });
                        }
                    } catch { /* socket best-effort */ }
                } catch (err) {
                    logger.error('Ghost table cleanup failed', {
                        tableId: String(t._id),
                        error: err.message,
                    });
                }
            }
        } catch (err) {
            logger.error('Ghost table scan error', { error: err.message });
        }

        freedTables += freedGhostTables;

        // ── Third pass: seats left behind by scans on a table nobody sat at.
        //    A scan alone no longer occupies a table, so a table that was only
        //    scanned stays 'free' - but its seats stay held (utils/tableSeats
        //    prunes idle ones only after TABLE_SEAT_IDLE_MINUTES, 30 by default),
        //    which can make a small table read "full" to the next diner.
        //    Once every seat is past the scan order window and the table has no
        //    open order, nobody is coming: drop them.
        let clearedSeatTables = 0;
        let skippedSeatTables = 0;
        let seatCandidates = 0;
        try {
            const seatOnlyTables = await Table.find({
                ...tenantScope,
                status: 'free',
                'seats.0': { $exists: true },
                seats: { $not: { $elemMatch: { lastSeenAt: { $gte: new Date(Date.now() - scanOrderWindowMinutes() * 60 * 1000) } } } },
            }).select('_id restaurant');
            seatCandidates = seatOnlyTables.length;
            for (const t of seatOnlyTables) {
                try {
                    // "Open" = still in the kitchen (paid or not) or served but unpaid,
                    // within the same 12 h sitting window the table release uses.
                    // A finished, paid order stays 'served' forever and must NOT
                    // count - old history would otherwise pin the seats.
                    const openOrder = await Order.exists({
                        table: t._id,
                        restaurant: t.restaurant,
                        createdAt: { $gte: new Date(Date.now() - 12 * 60 * 60 * 1000) },
                        $or: [
                            { status: { $in: ['awaiting-payment', 'new', 'preparing', 'ready'] } },
                            { status: 'served', paymentStatus: { $ne: 'Paid' } },
                        ],
                    });
                    if (openOrder) { skippedSeatTables += 1; continue; } // a party still cooking / unpaid keeps its seat
                    const r = await Table.updateOne(
                        { _id: t._id, restaurant: t.restaurant, status: 'free' },
                        { $set: { seats: [] } },
                    );
                    if (r.modifiedCount) clearedSeatTables += 1;
                } catch (err) {
                    logger.error('Scan-seat cleanup failed', { tableId: String(t._id), error: err.message });
                }
            }
        } catch (err) {
            logger.error('Scan-seat scan error', { error: err.message });
        }
        if (seatCandidates > 0) {
            logger.info('Scan-seat sweep', { candidates: seatCandidates, cleared: clearedSeatTables, keptOpenOrder: skippedSeatTables });
        }

        if (cancelled > 0 || freedTables > 0) {
            logger.info('Empty order sweeper finished', {
                candidates: orphans.length,
                cancelled,
                freedTables,
                freedGhostTables,
                graceMinutes,
                restaurant: restaurantId ? String(restaurantId) : 'all',
            });
        } else {
            logger.debug('Empty order sweeper finished', {
                candidates: orphans.length,
                cancelled,
                freedTables,
                freedGhostTables,
                graceMinutes,
            });
        }

        return { cancelled, freedTables };
    } catch (err) {
        logger.error('Empty order sweeper error', { error: err.message });
        return { cancelled: 0, freedTables: 0, error: err.message };
    }
}

function startScheduledEmptyOrderSweep() {
    if (String(process.env.EMPTY_ORDER_SWEEP_DISABLED).toLowerCase() === 'true') {
        logger.info('Empty order sweeper disabled via EMPTY_ORDER_SWEEP_DISABLED');
        return;
    }
    const minutes = Number(process.env.EMPTY_ORDER_SWEEP_MINUTES) || SWEEP_INTERVAL_MINUTES_DEFAULT;
    const intervalMs = minutes * 60 * 1000;

    // Fire an immediate pass ~10s after boot so an operator who just
    // restarted to fix a stuck table sees the effect without waiting
    // a full interval. Then run on the regular cadence forever.
    // #35 — cluster-locked via utils/scheduler. With several instances the
    // boot pass only runs when this instance wins the lease (i.e. no other
    // instance swept within the last interval).
    let bootPass = true;
    // The scheduled pass sweeps every tenant, so it must never inherit a
    // request's tenant context (tenantScopePlugin would narrow it).
    require('./scheduler').scheduleJob('empty-order-sweep', intervalMs, async () => {
        const r = await runWithoutContext(() => runEmptyOrderSweep());
        if (bootPass) {
            bootPass = false;
            const c = r.cancelled || 0;
            const f = r.freedTables || 0;
            if (c > 0 || f > 0) {
                logger.info(`Empty order sweeper boot pass: cancelled=${c}, freedTables=${f}`);
            } else {
                logger.debug(`Empty order sweeper boot pass: cancelled=0, freedTables=0`);
            }
        }
        return r;
    }, { initialDelayMs: 10 * 1000 });

    logger.debug(
        `Empty order sweeper scheduled every ${minutes}m (grace ${process.env.EMPTY_ORDER_GRACE_MINUTES || GRACE_MINUTES_DEFAULT}m, first pass in 10s)`
    );
}

module.exports = {
    runEmptyOrderSweep,
    startScheduledEmptyOrderSweep,
};
