# What changed in "visits", "total spent" and VIP

**For restaurant owners. Short version: your customer numbers now count only real, paid meals.**

## A visit is now a paid order
Until now the CRM counted every order a customer ever started as a visit. That included orders that were cancelled, orders still waiting for payment, and orders that were served but never marked paid.

From now on a **visit is an order that was paid and not cancelled**. Nothing else counts.

- Cancelled orders: not a visit.
- Orders waiting for payment (held): not a visit until they are paid.
- Orders served but not yet paid: not a visit until they are paid. If the customer pays later, the visit appears then.
- Partly paid and refunded orders: not a visit.

## "Total spent" follows the same rule
Total spent is the sum of those same paid orders. Before, it also included served orders that were never paid, so a customer could look like a big spender without having paid. Now the visit count and the total spent always agree.

## VIP and Regular
The tier rules did not change:

- **VIP:** 10 or more visits, or ₹20,000 or more spent.
- **Regular:** 3 or more visits, or ₹5,000 or more spent.
- **New:** everyone else.

What changed is what is counted. Some customers will move **down** a tier, because their cancelled or unpaid orders no longer help them reach it.

Example: a customer had 8 paid meals and 3 cancelled or held orders. Before, that was 11 visits and a VIP badge. Now it is 8 visits and Regular. When they reach 10 paid meals they become VIP.

## Other things you may notice
- **Last visit** is the date of the last paid order. A customer whose only recent order was cancelled now shows the date of their last real meal.
- A customer whose orders were all unpaid or cancelled still appears in your list, with 0 visits, ₹0 spent and "Never" as last visit.
- The Customer Follow-up page and the CRM page now show the same numbers.
- The CRM "Active customers" count did not change. It counts customers whose account is active, not customers who recently paid for a meal.

## Phone numbers
Customer phone numbers now show masked (for example +91 ******1234). The owner, and staff you give the "View full phone numbers" permission to, can switch on full numbers. Every time full numbers are shown or exported, a note is saved in the audit log.
