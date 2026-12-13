# Alexa skill

Lets Alexa control the smart plugs, each thermostat zone, and the garage doors.
Lights are left out on purpose: they already reach Alexa through their own skill,
and listing them twice would give Alexa two devices with the same name.

| Alexa sees | Say | Handled by |
|---|---|---|
| Each SmartThings smart plug, by its name | "Alexa, turn on the Christmas Tree" | `server/services/alexa.js` → SmartThings |
| Each zone (Upstairs, Downstairs, Primary Suite, Office) as a thermostat | "Alexa, set Upstairs to 70" · "make the Office warmer" · "set Office to off" · "what's the temperature in the Primary Suite?" | → `thermostat.js` |
| Each garage door | "Alexa, close the Garage Door" · "open the Garage Door" | → `garageDoors.js` |

How a request travels: **Echo → Alexa → AWS Lambda (`lambda/index.mjs`) → `POST /alexa` on the Pi.**
Alexa smart home skills can only call an AWS Lambda, so the Lambda just passes
each request through. All the logic is on the Pi. The Pi accepts a request only if
it carries the Lambda's shared secret *and* a Login with Amazon token for an
allowed Amazon account: an email that has an account in this app, or one listed
in `ALEXA_ALLOWED_EMAILS`.

Behaviour worth knowing:
- **Temperatures** are limited to 60–75 °F, the same as the dial and the app. Setting one switches
  the zone on and holds until the zone's next schedule change.
- **Heat or cool:** a zone has one target and the system picks heating or cooling itself. Alexa shows
  whichever it's doing. "Set to heat/cool/auto" just switches the zone on.
- **Garage doors** only move when their reed switch has a fresh reading, and only when the door isn't
  already where you asked. After moving, a door ignores new commands until it has finished travelling.
  Every move sends a push. Alexa asks you to confirm before it opens one.
- **New plugs or doors, or renamed ones:** say "Alexa, discover devices".

## Setup (about 30 minutes)

**AWS cost:** pick AWS's **Paid** plan. The Free plan suspends the account after 6 months, and the skill
stops with it. On the Paid plan, Lambda's free monthly allowance is 1 million requests and 400,000
GB-seconds. This skill uses roughly 9,000 requests and a few hundred GB-seconds a month, so it should cost
nothing, and well under a cent a month even without the allowance. You can set a spend limit when upgrading.

**Which Amazon account:** do steps 1, 3, 5 and 6 signed in as the Amazon account your Echo and Alexa app use.
A skill that isn't published only works on the account that created it. The AWS account can be any
account.

### 1. Login with Amazon security profile
1. developer.amazon.com → **Login with Amazon** → **Create a New Security Profile**. Name it "SmartHome".
2. Note its **Client ID** (starts `amzn1.application-oa2-client.`) and **Client Secret**.

### 2. Server settings
Add to the Pi's `server/.env`, then restart the server:
```
ALEXA_PROXY_SECRET=<a long random string, e.g. from: openssl rand -hex 24>
ALEXA_LWA_CLIENT_ID=<Client ID from step 1>
# Optional: Amazon account emails that aren't also logins for this app
ALEXA_ALLOWED_EMAILS=
```

### 3. Create the skill
1. developer.amazon.com/alexa/console/ask → **Create Skill**. Name it "SmartHome", pick the **Smart Home** model,
   and **Provision your own** hosting.
2. Copy the **Skill ID** (`amzn1.ask.skill.…`).

### 4. Create the Lambda
1. AWS console → switch the region (top right) to **US East (N. Virginia), us-east-1** before anything else.
   Alexa rejects a smart home Lambda in most other regions (for example Ohio, us-east-2), and a function
   can't be moved between regions later. Then Lambda → **Create function** → Author from scratch,
   runtime **Node.js 20.x**.
2. Replace the code with `lambda/index.mjs` from this folder (file name `index.mjs`, handler `index.handler`).
3. Configuration → General: timeout **8 s**, memory **256 MB**.
4. Configuration → Environment variables:
   - `SMARTHOME_URL` = `https://server.153home.online/alexa`
   - `ALEXA_PROXY_SECRET` = the same value as on the server
5. **Add trigger** → **Alexa** → **Alexa Smart Home** → paste the Skill ID.
6. Copy the function's **ARN**.

### 5. Connect the skill
1. Skill → **Smart Home** → Default endpoint: paste the Lambda ARN → Save.
2. Skill → **Account Linking**:
   - Grant type: **Auth Code Grant**
   - Web Authorization URI: `https://www.amazon.com/ap/oa`
   - Access Token URI: `https://api.amazon.com/auth/o2/token`
   - Client ID and Client Secret: from step 1
   - Authentication Scheme: **HTTP Basic**
   - Scope: `profile` (the Pi needs the account's email)
   - Save.
3. Copy the **Alexa Redirect URLs** shown on that page into the security profile:
   Login with Amazon → your profile → Web Settings → **Allowed Return URLs**.

### 6. Turn it on
1. Alexa app → More → Skills & Games → Your Skills → **Dev** → SmartHome → **Enable**, then sign in with your
   Amazon account.
2. "Alexa, discover devices." You should get the plugs, the four zones, and any garage doors.
3. If a plug appears twice (for example, it's also linked through the Smart Life skill), remove the other copy
   in the Alexa app.

If something doesn't work, the Pi's Console log shows every request (`[Alexa] …`), including why one was
refused. Lambda errors are in AWS CloudWatch.

## Adding a garage door (once the relay is wired)
Each door needs two things:
- **A relay channel** wired across the opener's push-button terminals. Boiler board 0x22 has CH1–CH3 free.
- **A reed switch** that reports into the sensor store as `"open"`/`"closed"` (or 1/0, with 1 = open).
  Any device can post one with `POST /sensors/<name>`. An RS485 node would need a garage module first.

Then add the door with your app login token (`token` in the web app's local storage). In JSON the
address is decimal: 0x22 = 34. Channel 0 = CH1.
```
curl -X POST https://server.153home.online/garage-doors \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"id":"main","name":"Garage Door","relay":{"address":34,"channel":0},"sensor":"garage-main"}'
```
Optional fields: `pulseMs` (default 500, how long to "press the button") and `travelSeconds` (default 20,
how long to ignore new commands after a move). The door is also added to the Console's relay map. Test it
with `POST /garage-doors/main/close` and `/open`, then say "Alexa, discover devices".
