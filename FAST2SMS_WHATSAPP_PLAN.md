# Plan: WhatsApp messages through Fast2SMS

Date: 2027-01-01, version 4. Status: plan only, no code. Version 2: each owner connects their own WhatsApp account, and the superadmin has a separate one. Version 3: only the superadmin writes templates, the alert dates are fixed by rules, and the credit fields stay. Version 4: all data of a gym, also the API key, is in the database and never in `.env`. The Meta Tech Provider route is on hold. The user plans to apply in 3 to 4 months.

Items marked **[D]** are defaults that the user can change. Items marked **[T]** are not clear in the Fast2SMS docs. Release 1b tests them.

## 1. Goal

1. A gym **owner** connects their own WhatsApp provider account (first provider: Fast2SMS).
2. The superadmin writes the templates. The owner sends them for verification from their own account with one button, and sends test messages.
3. A switch in Settings selects the way to send:
   - **Manual** (default): the phone share, as now. It uses no credits.
   - **Automatic**: EZTRACK sends the approved template after each bill and for the three plan expiry alerts. It uses the credits of the owner at the provider.
4. The cost of a message depends on the provider and the message type. EZTRACK is not the provider and does not sell the messages.
5. The **superadmin** connects a separate account for subscription and payment alerts to gym owners.

The Fast2SMS account and number that exist now belong to the gym, not to the superadmin (user decision).

## 2. How the connection works

```
Web / mobile app -> EZTRACK server -> queue (database) -> Fast2SMS -> Meta -> member
                          ^                                   |
                          +------ webhook: delivery status ---+
```

- Only the server talks to Fast2SMS. The API key never goes to the web or mobile app.
- Meta approves the templates, not Fast2SMS. Fast2SMS passes the request to Meta.

| Need | Fast2SMS call |
|---|---|
| Number, WABA ID, quality, limit | `GET /dev/dlt_manager/whatsapp?type=number` |
| Create a template | `POST /dev/whatsapp/v26.0/{waba_id}/message_templates` |
| List templates and status | `GET /dev/whatsapp/v26.0/{waba_id}/message_templates` |
| Sample file for a template with a file | `POST /dev/whatsapp/v26.0/{phone_number_id}/media_handle` |
| Upload a bill | `POST /dev/whatsapp/v26.0/{phone_number_id}/media` |
| Send | `POST /dev/whatsapp/v26.0/{phone_number_id}/messages` |
| Status of one message | `GET /dev/whatsapp/{request_id}` |
| Status of the last 3 days | `/dev/whatsapp_logs` |
| Create the webhook | `POST /dev/webhook/v2/whatsapp` |
| Balance | `POST /dev/wallet` |

**Use the "META Format" send call, not the simple GET call.** Reasons:
- The simple call puts the member name and phone in the URL, and URLs go into logs.
- The simple call separates values with `|`. A name that contains `|` breaks the message.
- The Meta format is the same at Meta and at most other providers. A later change of provider is then small.

**Do not use "Direct Send"** (no template). It needs a number with a 100K limit.

## 3. Main decisions

1. **Two types of connection, one code.** A connection belongs to one gym, or to the platform (superadmin). They never share a key, a number, templates or a balance.
2. **The API key and all WhatsApp data of a gym are in the table `WhatsAppConnection`, never in `.env` or on Render** (user decision). The owner enters the key in Settings. The server encrypts it with `ENCRYPTION_KEY`, as for Aadhaar. The key is write-only: the screen shows only the last 4 characters. Logs, audit entries and the superadmin view never show it.
3. **Only an OWNER can connect, change or disconnect the account and change the switch [D].** Only an OWNER can send templates for verification. A MANAGER can send tests. STAFF can only see the message status.
   **Only the superadmin writes templates** (user decision). Owners cannot write or change them. Meta approves templates for each account, so each owner sends the same templates from their own account.
4. **Manual is the default for all gyms.** A deploy changes nothing for a gym that does not connect an account.
5. **Automatic can be turned on only when** the connection works and the necessary template is approved. The screen shows what is missing.
6. **Every message goes through a database queue.** A bill save never waits for the provider and never fails because of it.
7. **A provider interface** (`services/whatsapp/provider.py`): check account, balance, numbers, create template, template status, upload file, send, message status, read webhook. First `Fast2SmsProvider`, then others. Each provider also says what it can do, because not all have each function.
8. **`FakeProvider` for local work and automatic tests.** The server uses it when `WHATSAPP_PROVIDER_MODE` is not `real`, so tests cannot send a real message.
9. The superadmin has one stop switch for all automatic sends, for an emergency.

### 3.1 Credits and cost

- The credits are the balance in the provider account of the owner. The owner buys them from the provider.
- A rate card keeps the cost by **provider + message type**. Only the superadmin sets the rates.

| Provider | Unit | Utility | Authentication | Marketing | Service (reply in 24 hours) |
|---|---|---|---|---|---|
| Fast2SMS | Rupees | about 0.25 | about 0.25 | about 0.95 | check in Release 1b |
| Next provider | its own unit | its own rate | its own rate | its own rate | its own rate |

- Before a send, EZTRACK shows the estimate: "1 Utility message, about Rs 0.25. Balance: Rs 182.40."
- After a send, EZTRACK saves the real charge (`amount_debited` in the webhook **[T]**). If it is different from the rate card, the screen shows a notice.
- The balance at the provider is the truth. EZTRACK keeps only a usage list: messages and cost by type and by month.
- A failed message is refunded by Fast2SMS in about 2 days. Show it as "refund expected".
- **Keep what is coded for credits** (user decision): `whatsappCreditsMonthly` on the plans, `whatsapp_credit_rates`, and their screens. There is no wallet or credit ledger in the code yet, only these two.
- Each connection has a field `paidBy`: `OWNER` now, `PLATFORM` later. When EZTRACK is a Tech Provider, `PLATFORM` connections use EZTRACK credits and the saved rates. The queue, templates and alerts do not change.
- Until then, the plan credits are not used for a send. The Subscription page must not show them as the balance for Fast2SMS.

## 4. Templates

### 4.1 Flow

**Superadmin**
1. Writes each standard template with names such as `{customerName}`. The server changes them to `{{1}}`, `{{2}}` and adds samples.
2. Sees the preview, the checks (4.2) and the message type. Then publishes it.

**Owner**
1. Connects the account. The screen then shows the published templates, read-only, and the button **"Send for verification"**. One button sends all of them.
2. Sees the status of each one: Not sent, In review, Verified or Rejected.
3. Selects "Send test", types a number and gets the message with sample values.
4. Can turn on Automatic for each message type when its template is verified.

Status at the provider: `PENDING -> APPROVED` or `REJECTED`. Later Meta can set `PAUSED` or `DISABLED`. The server asks every 10 minutes while a template is `PENDING`, and one time a day after that. The docs show no webhook for template status.

The texts for the phone share stay separate. They need no approval, and the owner can still change them.

### 4.2 Checks before we send it for approval

- The text does not start or end with a variable.
- No two variables are next to each other. The text is not only variables.
- The body has 1024 characters or fewer. The name has only `a-z`, `0-9` and `_`.
- Each variable is in the allowed list and has a sample.
- A Utility text with words such as "offer", "discount" or "join now" shows a warning.

### 4.3 Changes to an approved template

Do not edit an approved template. Make a new version, for example `ez_bill_v2`. The owner sees "New version available" and sends it for verification. The old version sends until the new one is approved. If Meta rejects the new one, nothing stops.

### 4.4 First templates

Keep them short and factual, so that Meta accepts them as **Utility**. Meta can change them to **Marketing**, which costs more.

| Name | File | Text |
|---|---|---|
| `ez_test_v1` | none | Hello {{1}}, this is a test message from {{2}}. No action is necessary. |
| `ez_bill_v1` | image | Hi {{1}}, your bill {{2}} from {{3}} is attached. Total: Rs {{4}}. Paid: Rs {{5}}. Balance: Rs {{6}}. Thank you. |
| `ez_bill_text_v1` | none | Hi {{1}}, your bill {{2}} from {{3}} is ready. Total: Rs {{4}}. Paid: Rs {{5}}. Balance: Rs {{6}}. Thank you. |
| `ez_plan_before_v1` | none | Hi {{1}}, your membership at {{2}} ends on {{3}} ({{4}} days left). For help, call {{5}}. Thank you. |
| `ez_plan_expiry_v1` | none | Hi {{1}}, your membership at {{2}} ends today, {{3}}. For help, call {{4}}. Thank you. |
| `ez_plan_grace_v1` | none | Hi {{1}}, your membership at {{2}} ended on {{3}}. It is not renewed yet. For help, call {{4}}. Thank you. |

One bill template serves admission, renewal, re-admission and protein. `ez_bill_text_v1` is for a bill whose file did not arrive. The present texts ("Renew now", "Let's crush it!") can become Marketing. They stay for the phone share only.

## 5. Database (Alembic `019`, new tables and one new column)

- `WhatsAppConnection`: gym (empty = platform), provider, encrypted key, last 4 characters, number ID, WABA ID, display name, quality, limit, status, last error, last check, balance, webhook ID, webhook secret, daily limit, `paidBy`. One for each gym, and one for the platform. A number can be in only one connection.
- `WhatsAppStandardTemplate`: use (bill, bill text, before, expiry, grace, test), name, version, language, type, body, variable order, samples, file type, published. Only the superadmin writes it.
- `WhatsAppApiTemplate`: connection, standard template, type given by Meta, provider ID, status, reject reason, last check. Unique on connection + standard template.
- `WhatsAppMessage`: connection, gym, member, invoice, template, phone, values, status, `dedupeKey` (unique), `requestId`, `wamid`, error, attempts, next attempt, estimate, real cost, creator, times.
- `WhatsAppOptOut`: connection, phone, source, date. Unique on connection + phone.
- `WhatsAppRate`: provider, message type, unit, cost.
- `GymSettings.whatsappSendMode`: `MANUAL` (default) or `AUTO`, with a switch for bills and one for each of the three alerts.
- No new fields for the days: use `expiryRange` and `postExpiryGraceDays`.

`enableWhatsAppReminders` and `WhatsAppTemplate` stay for the phone share. Add the new tables to `services/gym_purge.py`, or the deletion of a trial gym fails.

## 6. Send a message

### What starts a message when the mode is Automatic

| Event | Template | When |
|---|---|---|
| New admission, renewal, re-admission or protein bill | Bill | After the bill is saved |
| Plan Expiry Alert | Before | From `expiryRange` days before the due date, every 3 days |
| Plan expiry | Expiry | On the due date |
| Plan Expiry Grace | Grace | Every 3 days after the due date, up to `postExpiryGraceDays` days |

### Alert dates

- D is the due date (`NextDuedate`). N is "Plan Expiry Alert (Days before Due Date)". G is "Plan Expiry Grace (Days after Due Date)". Both are in Settings > General now.
- The 3-day interval is a constant in the code. The screen shows it as read-only.
- **Before:** D-N, then every 3 days. Send only when the date is before D. If the next date is on or after D, do not send it. The expiry message replaces it.
- **Expiry:** one message on D.
- **Grace:** D+3, D+6 and so on, while the date is not after D+G.
- A renewal changes D, so all old alerts stop at once.
- The new default for both is 7 (user decision, was 30). Release 1a changes the default in the model, the schema, and the web and mobile apps. It changes no saved values of existing gyms.
- A value of 0 turns off that type of alert. The web page shows 30 when the value is 0 (`|| 30` in `AdminSettings.jsx`). Correct this in the same work.

Example from the user: due on the 3rd, last alert on the 1st. The next one would be on the 4th, so it is not sent. The member gets the expiry message on the 3rd.

| N and G | Dates | Messages for a member who does not renew | Cost at Rs 0.25 |
|---|---|---|---|
| 7 and 7 | D-7, D-4, D-1, D, D+3, D+6 | 6 | Rs 1.50 |
| 30 and 30 (the old default) | D-30 to D-3, D, D+3 to D+30 | 21 | Rs 5.25 |

**Warning:** with N = 30, a member with a monthly plan gets the first alert on about the day of payment. Members can block the number, and Meta then lowers its quality and limit. Before the owner turns on alerts, show the count and the cost for the next 30 days. Show a warning when N is 15 or more. The same two values also control the dashboard and Analytics, so a change there changes those numbers too.

**Not automatic:** the reminder for an unpaid bill (Pending Balances > Remind). It stays a manual phone share.

**The bill is always an image, never a PDF** (user decision). It is the same as the manual share: one image with the text below it. The PDF stays for Download and Print.
- Mobile makes the PNG now, in the module `eztrack-whatsapp`. Expo Go does not have this module, so there the server gets no image and sends the text bill.
- The web app makes only a PDF now. Add a step in the browser that changes the page to an image.
- Keep the file below 5 MB. A bill with more than one page becomes one tall image.
- WhatsApp can cut the preview of a tall image in a template. A tap opens the full image. Release 1b checks how a real bill looks **[T]**.

The apps make the image, not the server. After the save, the app uploads it. The server waits for it for up to 10 minutes. If it does not arrive (the user closed the page), the server sends `ez_bill_text_v1`.

### Steps

1. A user or a schedule asks for a message. The server adds a `QUEUED` row with a `dedupeKey`.
2. A worker takes rows with `FOR UPDATE SKIP LOCKED`. Render runs 2 workers, and each row must go to only one.
3. The worker **checks again**: mode, connection, opt-out, read-only gym, template status, daily limit, and that the reason is still true. It takes the gyms in turn, so one large gym does not block the others.
4. It sends with the header `X-F2S-Duplicate-Key` = message ID. Fast2SMS then ignores a repeat for 48 hours.
5. It saves `request_id` and `wamid`.
6. The webhook changes the status.

Examples of `dedupeKey`: `bill:{invoiceId}:1`, `before:{memberId}:{dueDate}:{alertDate}`. A manual "Send again" uses the next number.

### Webhook

- EZTRACK creates the webhook in the account of the owner when they connect. The owner does nothing by hand.
- Address: `POST /api/public/whatsapp/{provider}/{connectionId}`. Each connection has its own secret. Add it to the CSRF exempt list. `/api/public` is already free of the read-only block.
- The docs show no signature. Send the secret of the connection in a custom header, and compare it in constant time. Refuse all other calls.
- Answer 200 quickly. The same event can come more than one time.
- A status only moves forward: sent, delivered, read. A late "delivered" does not replace "read".
- Find the message only inside that connection. One owner can never change the message status of another gym.
- Match on `requestId` or `wamid` **[T]**.
- Each hour, check messages with no final status through the report call. This repairs lost webhooks.

## 7. Problems and answers

### Account and number
Each of these stops only the connection that has the problem. Other gyms continue.

| Case | Answer |
|---|---|
| Wrong key at connect | Check the key with a balance call before the save. Show the reason. Save nothing. |
| Key without all permissions (433) | Say which one is missing: WhatsApp, Webhooks or Wallet. |
| Key expired or revoked later (412, 430, 431) | Stop the queue of this gym. Show a red notice to the owner. Bills offer the phone share. |
| Wallet empty (416) | The same, with the text "Recharge at Fast2SMS". Warn before this, at a balance that the owner sets. |
| No first recharge (999) | Tell the owner to recharge Rs 100 or more one time. |
| The account has more than one number | The owner selects one. |
| The number is already in another gym | Refuse. Two gyms on one number mix the replies and the opt-outs. |
| Owner changes to another account | Old templates do not exist there. Mark them as old, set the mode to Manual, and show "Send for verification". |
| Owner disconnects | Cancel queued messages, delete the webhook, delete the key. Keep the message history. |
| Account already has 10 webhooks | Show the reason and the steps to delete one in the panel. |
| Number disconnected or quality is red | Stop reminders. Bills use the phone share. |
| Limit of 250 different people in 24 hours (new, unverified business) | Daily limit below 250. Bills go first, reminders wait. |
| The provider is down | Try again after 1, 5, 30 minutes and 2 hours, then `FAILED`. |
| The server gets no answer (timeout) | Try again with the same duplicate key. This does not send twice. |
| First try gave a server error, and the repeat gives the same error | Do not use a new key automatically. Check the report. Then show `UNKNOWN` and let the user decide. |
| `ENCRYPTION_KEY` changes | Read with the previous key, as for Aadhaar. If that fails, ask the owner to enter the API key again. |
| Messages wait for some hours because of a problem | Cancel reminders that are more than 24 hours old. Ask before the send of old bills. |

### Templates
| Case | Answer |
|---|---|
| Rejected | Show the reason to the owner and the superadmin. The superadmin publishes a new version. |
| One template is rejected in one account only | Only that message type stays manual for that gym. |
| Changed to Marketing by Meta | Save the new category, show the new cost, and stop automatic sends of this template until the owner accepts it. |
| Paused or disabled later | The daily check finds it. Use the phone share. |
| Name already used or deleted (blocked for 30 days) | The version number makes a new name. |
| Automatic is on, but the template for one event is not approved | That event uses the phone share. The others stay automatic. |
| Template deleted in the Fast2SMS panel | The next check marks it as missing. |
| Value is empty or has a new line, tab or many spaces | Clean each value. Use "-" or "Member" for an empty one. |

### Members and phones
| Case | Answer |
|---|---|
| WhatsApp and Mobile are different | Use WhatsApp first, then Mobile. |
| No phone, or not an Indian number | Do not queue. Show the reason and the phone share. |
| Number is not on WhatsApp | `FAILED` with a clear text and a "Share from phone" button. |
| One phone for a family | Send one message for each member. The name makes it clear. |
| Wrong number (another person gets the bill) | Show the number before a manual send. Do not put Aadhaar or the address in the text. |
| Member replies STOP | Add an opt-out. Stop reminders. The gym can still share by hand. |
| Member asks a question in a reply | EZTRACK has no inbox in this plan. The text gives the gym phone. Replies show in the Fast2SMS panel **[T]**. |

### Bills and reminders
| Case | Answer |
|---|---|
| Automatic is on and the user also shares by hand | The bill window shows "Sent automatically". The share button stays, as a second choice. |
| Two taps on "Send" | The same `dedupeKey` gives one message. |
| Bill changed after it was sent | Show "Bill changed after send" and offer "Send again". |
| Bill deleted before the message goes | The second check cancels the message. |
| Member renews before the reminder goes | The due date changed, so the message is cancelled. |
| Imported or old bills | Never send automatically. Send only for a new bill from a billing form. |
| Bill made offline on the phone | Send after the sync, when the bill has its real number. |
| Server was off on an alert date | Skip that alert. The next dates do not move, so the 3-day interval stays. The expiry message can go 1 day late, with the "ended on" text. |
| Night | Alerts go at 10:00 in the time zone of the gym (`GymSettings.timezone`). If the server was off at 10:00, they can go until 20:00 on the same day. Bills go at once. |
| Date error near midnight | Use the time zone of the gym for dates. `datetime.now()` on the server is UTC, so "days left" is wrong before 05:30 IST. |
| Owner turns on alerts when many members are in the window | Do not send missed alerts. Start with the next date of each member. Show the count and the cost first. |
| Member has no due date, or is deleted | No alerts. |
| Owner changes N or G later | New dates apply from the next day. An alert that was sent is not sent again. |

### Platform
| Case | Answer |
|---|---|
| **Render free plan sleeps** | Schedules and webhooks are not reliable. Use the paid plan before Release 3. |
| Gym is read-only or the trial ended | No automatic messages. |
| Trial gym | It can connect, because the owner pays the provider. |
| One gym sends too much | It uses only its own credits. The daily limit protects its number. |
| Tests send real messages | `FakeProvider` is the default when `WHATSAPP_PROVIDER_MODE` is not `real`. |
| Privacy | Member names, phones and bills go to Fast2SMS and Meta. Update the privacy page. Record consent at admission. |

## 8. Screens

**Owner: Settings > WhatsApp (web first, then mobile)**
1. **Connection**: provider, API key, number. Then name, quality, limit, balance, "Check again", "Disconnect".
2. **Templates**: read-only list with preview, cost and status, "Send for verification", "Refresh status", "Send test".
3. **Messages**: list with status, error and cost. Totals by type for the month.

**Owner: Settings > General**
- "Send WhatsApp messages": Manual or Automatic. Under Automatic: a switch for bills, Plan Expiry Alert, plan expiry and Plan Expiry Grace. The interval shows "3 days", read-only. If something is missing, the screen shows it with a link.

**Bill saved window**
- Manual: as now. Automatic: "WhatsApp: sending, sent, delivered" or the reason for a failure, with "Share from phone".

**Superadmin > WhatsApp**
- Its own connection, templates and test, with the same components.
- Standard templates for gyms: write, publish, and make a new version. A new version does not change a gym until the owner sends it for verification and Meta accepts it. A list shows which gyms have which version.
- Rates for each provider. The stop switch. A list of gyms with provider, status and last error, with no keys and no message text.

**Alerts from the superadmin to gym owners**: trial ends, subscription ends in 7, 3 and 1 days, subscription ended, payment received.
- They go to the WhatsApp number of the default branch, then to its phone. An owner account has no phone number (user decision).
- Some branch fields contain two numbers. Use the first valid one, and show it on the gym page of the superadmin.

## 9. Releases

Each release: agy codes, Sonnet reviews one time, Haiku tests. The checks become scripts.

**Release 0: look at the account (read only).** Use the browser on the Fast2SMS panel: number status, display name, quality, limit, balance, templates, webhooks. Create nothing.

**Release 1a: connection, templates, test send.** Migration 019, provider, encrypted key, queue, webhook, rates, superadmin templates, Settings > WhatsApp on the web. Sending stays Manual. Test it locally with `FakeProvider`, then deploy.

**Release 1b: proof with the real account, in the live app.** Do this before Release 2, because it answers all **[T]** items.
1. Make the API key in the Fast2SMS panel. Enter it in Settings > WhatsApp of the gym. It is stored encrypted.
2. Send the templates for verification. Wait for the answer from Meta.
3. Send `ez_test_v1`. Repeat it with the same duplicate key and make sure that only one arrives.
   Send each template only one time, and only after it is verified (user decision: the balance is small). The repeat with the same key costs nothing.
4. Send a real bill image by `media_id`. Look at the preview on a phone.
5. Look at the webhook: which ID it has, and if our secret header arrives.
6. Record the real charge for each type, with tax, and what a failed message looks like.

**Release 2: automatic bills.** The Manual / Automatic switch, the bill image, status in the bill window, web and mobile.

**Release 3: automatic reminders.** Before, expiry and grace alerts, opt-out. Needs the paid Render plan.

**Release 4: superadmin connection and subscription alerts.** It uses the same code. It needs a second number and account for the platform.

**Release 5: a second provider, or EZTRACK as Tech Provider** (application planned in 3 to 4 months). Then add the credit ledger and `PLATFORM` connections.

Example: 200 monthly members, one bill each and N = 7: 4 alerts up to the due date + 1 bill = 5 messages each. This is 1000 messages, about Rs 250 in a month at Fast2SMS. The owner pays this to Fast2SMS.

## 10. Tests

- Backend (`FakeProvider`): duplicate key, two workers, timeout, each error code, webhook order, wrong secret, other gym cannot read messages, opt-out, the API never returns a key, a webhook of one gym cannot change another gym, one broken connection does not stop others, Manual mode never queues, alert dates for N and G of 0, 1, 3, 7 and 30, an alert on or after D is not sent, renewal stops alerts, IST dates, read-only gym, gym purge.
- Playwright: connect, superadmin template checks, an owner cannot change a template, verification status, test send, Manual / Automatic switch.
- Maestro: a bill in Manual mode opens the phone share, and in Automatic mode shows the status.
- Real sends by the agents: only to the two permitted test numbers.

Fix in the same work (found in `backend/routers/automation.py`):
- The "overdue" reminder is about an unpaid bill, but it uses the "Membership Expired" text. Add a "Payment Due" type.
- It uses Mobile before WhatsApp. The bill reminder does the opposite. Use one phone function for both.
- A nightly job sets expired members, but it waits 24 hours after each server start. Reminders must use `NextDuedate`, not `status_computed`.

## 11. Decisions by the user (2027-01-01)

- The number belongs to the gym. The superadmin has a separate one.
- Bills are an image with text, never a PDF.
- Only the superadmin writes templates. Owners send them for verification from their own account.
- The credit fields that are coded stay.
- Three alerts: before, expiry day, grace. The interval is 3 days and read-only. The days come from Settings > General.
- One more message: the bill.
- Alerts go at 10:00 in the time zone of the gym. Templates are in English.
- The live gym (RMG) uses 7 and 7.

Decisions for Release 2 (2027-01-02):
- Build automatic bills. The Manual / Automatic switch is in Settings > General. Manual is the default.
- Check the provider balance before each automatic send. If it is too low for the message, do not send. Show the reason and the phone share.
- The "Bill saved" window (with Download and WhatsApp) shows the send status. It shows a low balance banner when the balance is near the limit.
- **[D]** The low balance limit is Rs 50 (about 200 bills). The owner can change it.
- A failed balance check or a low balance never stops the save of the bill.
- Bill image: for a bill that is saved online, the web or mobile app makes the image and uploads it. For a bill that is saved offline, the server makes the image after the sync and sends it. Nobody must open the app.
- **[D]** An offline bill that is older than 48 hours is not sent. The owner sees it in Settings > WhatsApp > Messages.

## 12. Setup of the gym account

| Step | Who | When |
|---|---|---|
| Recharge the wallet with Rs 100 or more | User (a payment) | Before Release 1b |
| Look at the number, display name, limit and balance | Agent, in the browser | Release 0 |
| Make an **extra** API key: full access to WhatsApp and Webhooks, view access to Wallet, no other product | Agent, in the browser | Release 1b |
| Enter the key in Settings > WhatsApp | Agent or owner | Release 1b |

Make the key only when the Settings page is live. Before that there is no safe place for it. Do not write it in the chat, a file, a log or a screenshot.

## Sources

Fast2SMS docs (read 2027-01-01): [index](https://docs.fast2sms.com/llms.txt), [duplicate protection](https://docs.fast2sms.com/reference/duplicate-protection), [API keys](https://docs.fast2sms.com/reference/api-keys-and-permissions), [create template](https://docs.fast2sms.com/reference/createtexttemplate), [send media template](https://docs.fast2sms.com/reference/sendmediatemplate), [webhook](https://docs.fast2sms.com/reference/whatsapp-webhook), [error codes](https://docs.fast2sms.com/reference/error-code-list), [prices](https://www.fast2sms.com/help/?p=16633). Limits: [Meta messaging limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits). Template rules: [Wati](https://support.wati.io/en/articles/11463458-whatsapp-message-template-guidelines-naming-formatting-and-translations), [360dialog](https://docs.360dialog.com/docs/resources/templates).
