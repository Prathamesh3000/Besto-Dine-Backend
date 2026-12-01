// How long a diner who scanned a table QR has to place a FIRST order.
//
// After the window, the table session is over: the scan token no longer
// opens ordering (orderCreateService), the sweeper frees a table that only
// that scan was holding (emptyOrderSweeper), and the customer app signs the
// diner out and leaves the menu browse-only until they scan again.
//
// A diner who has placed at least one order is never timed out by this -
// later rounds are allowed for as long as the scan token lives.
//
// Override with SCAN_ORDER_WINDOW_MINUTES (positive number).
const DEFAULT_MINUTES = 5;

function scanOrderWindowMinutes() {
    const n = Number(process.env.SCAN_ORDER_WINDOW_MINUTES);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_MINUTES;
}

module.exports = { scanOrderWindowMinutes, DEFAULT_MINUTES };
