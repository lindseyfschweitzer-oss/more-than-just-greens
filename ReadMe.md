# More Than Just Greens

Run the site with `npm start` and its automated checkout tests with `npm test`.

## Stripe Checkout

Lunch pickup orders and class bookings both use Stripe-hosted Checkout. Use the Stripe account for this business and verify the public business name and statement descriptor before going live.

### Local sandbox

1. Open `.env` in the project root. If it is missing, copy `.env.example` to `.env`. Leave `PUBLIC_BASE_URL=http://localhost:3000` for local testing.
2. Select a sandbox in the Stripe Dashboard and paste its secret or restricted API key after `STRIPE_SECRET_KEY=`. Use a key beginning with `sk_test_` or `rk_test_`.
3. Install the [Stripe CLI](https://docs.stripe.com/stripe-cli), run `stripe login`, then run `stripe listen --events checkout.session.completed,checkout.session.expired --forward-to localhost:3000/api/stripe-webhook`. Keep it running and paste the signing secret it prints after `STRIPE_WEBHOOK_SECRET=`.
4. Restart `npm start`. The terminal should show “Stripe Checkout configured in test mode.” Add current or upcoming dates to the CSVs to make checkout available.

The local `.env` file is ignored by Git. Hosting environment variables take precedence over its values.

### Hosted setup

1. Deploy the Node server with `npm start` on a host that supports HTTPS and persistent storage. Set `PUBLIC_BASE_URL` to the site's public origin, such as `https://example.com`.
2. In the Stripe Dashboard, start in a sandbox. Set `STRIPE_SECRET_KEY` in the server's environment with a sandbox key. A restricted key needs access to create, read, and expire Checkout Sessions. Keep the key in the host's secret settings.
3. Create a Stripe webhook destination at `https://example.com/api/stripe-webhook` for `checkout.session.completed` and `checkout.session.expired`. Use snapshot events and set its signing secret as `STRIPE_WEBHOOK_SECRET` in the server's environment.
4. Add current or upcoming entries to `dishes_by_pickup_date.csv` and `dishes_by_cooking_date.csv`, then test payments and cancellations. The lunch menu uses the newest pickup date and Eastern time. Once sandbox checkout works, set the live key and the secret for a separate live webhook destination.

Checkout charges the CSV prices in USD using card payments. If the business needs sales tax calculated at checkout, configure and test tax collection before enabling live payments.

### Orders and inventory

Use one Node process with a private persistent file. Set `BOOKINGS_DATA_FILE` to its writable path. The default is `~/data/class-bookings.json`. Use separate data files for sandbox and live payments.

Fulfill records with `status: "paid"`. Pickup records contain the customer email, order items, pickup window, and any special request. Class records contain the attendee's booking details. Use the Stripe Dashboard for payment records, and match a pickup payment to the local order with its Stripe `booking_id` metadata. The app reserves pending quantities and subtracts paid orders from inventory, so use the lunch CSV's **Total Sold** column for sales recorded outside this checkout.
