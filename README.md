# geba-server

Small Node.js server for the Geba app: trials, plans, payments, locks and the owner's web dashboard.
It runs on Render (free plan is enough to test) with a Neon Postgres database.

## Deploy
1. Neon: create a project, copy the connection string (keep `?sslmode=require`).
2. Render: New > Web Service from this repo. Build command `npm install`, start command `npm start`.
3. Add the environment variables below, deploy, and open the address. It must say **geba ok**.
4. Put the same address in `Config.kt` (`BASE`) in the Geba app repo.
5. Keep the free server awake with a 5-minute UptimeRobot ping, and move to a paid plan once real money is involved.
   (An always-on free server uses almost all of Render's free hours. Check your other services.)

## Environment variables
| Name | Needed | What |
|---|---|---|
| `DATABASE_URL` | yes | Neon connection string |
| `PAYMENT_MODE` | yes | `manual` (crew pays your telebirr number) or `chapa` (Chapa checkout) |
| `PAY_NUMBER` | manual | Your telebirr number shown to crews |
| `COLLECTOR_KEY` | manual | Secret shared with the collector phone (type it in the app: tap "This trip" 7 times) |
| `ADMIN_KEY` | yes | Password for `/admin`. Use a different long random value |
| `TRIAL_DAYS` | no | Free trial length, default 7 |
| `PUBLIC_URL`, `CHAPA_SECRET_KEY` | chapa | Server address and Chapa key |
| `RECEIPT_MODE` | no | `log` (default), `on` or `off`. See "Receipt check" |
| `RECEIVER_NAME` | recommended | Your name exactly as telebirr shows it, used to confirm a receipt was paid to you |
| `RECEIPT_REQUIRE_PAYER` | no | `1` = receipt payer's last 4 digits must match the crew's number |
| `RECEIPT_BASE` | no | Receipt site, default `https://transactioninfo.ethiotelecom.et` |

Make secrets with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Never put them in GitHub or in a chat.

## Prices
Set in `server.js` (`PLANS`): **day 20, week 110, month 350** birr. The app reads them, so changing a number needs no new app.
A payment opens the biggest plan its amount covers (under 20: nothing; 20-109: day; 110-349: week; 350+: month). Extra money is not refunded.

## How it identifies crews
By telebirr number plus the phone's Android ID. One trial per number and per phone; the same number gets its time back after a reinstall;
at most 2 phones per number. Time is counted on the server's clock.

## Payments
- **Manual**: the owner's collector phone posts each "received" message (`/collector/payment`). A crew's code (`/redeem`) opens the plan when it matches, once.
- **Receipt check**: if the code is not from the collector phone, the server opens the official receipt for that code
  (it builds the address itself and never opens a link the crew sends) and checks: code present, credited party is you, status Completed, settled amount,
  paid in the last 7 days. `log` mode only records what it saw (Payments tab > Receipt checks); switch to `on` when real receipts show "Passed".
  Not yet verified against the live Ethio telecom site from Render.
- **Chapa**: `/pay` starts a checkout; the server confirms with Chapa before adding time.

## Dashboard (`/admin`)
Enter `ADMIN_KEY`. Overview (crews, active, trials, money today / month), Crews (search, block, give days, add by hand), Payments
(paid list, unclaimed money with "Give to...", receipt checks), Control (pause everyone, message, update link, minimum app build).
Blocks and pauses reach a phone the next time it is online.

## Main endpoints
`GET /` health, `GET /status`, `POST /trial`, `POST /redeem`, `POST /collector/payment`, `POST /pay`, `/chapa/*`, `/admin` and `/admin/api/*` (admin key).

## Files
`server.js` (all logic), `admin.html` (dashboard, self-contained), `package.json`.
