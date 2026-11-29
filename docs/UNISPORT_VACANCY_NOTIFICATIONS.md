# UniSport Vacancy Notifications & Auto-Booking Feasibility

*Research note based on inspection of the official UniBE mobile application (`ch.unibe.campusapp.apk`, Flutter/Dart AOT disassembly).*

Related: [UniSport Integration](UNISPORT_INTEGRATION.md)

---

## 1. How Free-Spot Notifications Work in the Official App

When a UniSport offer is full and a user subscribes to be notified if a spot opens up, the official UniBE app relies on **Firebase Cloud Messaging (FCM)** rather than WebSockets, Server-Sent Events (SSE), or client polling.

### 1.1 Device & Affiliation Push Registration
`PushRemoteDataSourceImpl` (`package:data/core/push/remote/push_remote_data_source_impl.dart`) obtains an FCM token via `FirebaseMessaging.getToken()` (`deviceToken`) and registers it against `https://api.uniapp-backend.unibe.ch/api/v3`:

| Endpoint | Method | Purpose | Auth / Payload |
| --- | --- | --- | --- |
| `/device-settings/register-device` | `POST` | Registers the FCM token and language | `{"deviceToken": "...", "language": "..."}` |
| `/device-settings/add-affiliate-id` | `POST` | Binds the `deviceToken` to the user's affiliation | `Authorization: Bearer <id_token>`, `X-UNICAMPUS-AFFILIATION`, `deviceToken` |
| `/device-settings/remove-affiliate-id` | `POST` | Unbinds an affiliation from the `deviceToken` | `Authorization: Bearer <id_token>`, `X-UNICAMPUS-AFFILIATION`, `deviceToken` |
| `/device-settings/change-language` | `POST` | Updates notification language | `deviceToken`, `topics` |
| `/device-settings/update-device-settings` | `POST` | Updates push preferences | `deviceToken` |
| `/device-settings/subscribe-topics` | `POST` | Subscribes to push topics | `deviceToken`, `topics` |
| `/device-settings/unsubscribe-topics` | `POST` | Unsubscribes from push topics | `deviceToken`, `topics` |

### 1.2 Subscribing to an Offer's Free Places
`SportAuthRemoteDataSourceImpl::onSubscribeToVacanciesStatus` (`package:data/sport/remote/sport_auth_remote_data_source_impl.dart`) calls:

```text
POST https://api.uniapp-backend.unibe.ch/api/v3/sports/offers/aboFreePlaces/<OFFER_ID>?locale=<de|en>
Authorization: Bearer <ID_TOKEN>
X-UNICAMPUS-AFFILIATION: <AFFILIATION>
```

When a registered participant cancels and a spot becomes available, the UniBE backend sends an **FCM push notification** to the registered mobile `deviceToken`(s) via Firebase.

---

## 2. Feasibility for Auto-Booking ("Snipe on Vacancy") in BetterIlias

### 2.1 Why BetterIlias Cannot Intercept the FCM Push Directly
* **App-bound Firebase credentials:** FCM device tokens are issued by Google Play Services / APNs specifically for `ch.unibe.campusapp` using UniBE's Firebase project configuration.
* **No web/API notification feed:** Because notifications are pushed directly from the UniBE backend to Firebase (`deviceToken`), a third-party web backend like BetterIlias cannot mint a valid `ch.unibe.campusapp` FCM token or listen to UniBE's push stream on its own.

### 2.2 Alternative Approaches & Constraints

| Approach | How it works | Constraints / Trade-offs |
| --- | --- | --- |
| **1. Targeted Offer Polling** | While a user arms a watch for a specific `offer_id`, the backend periodically polls `GET /sports/offers/getOffer/{offerId}` and immediately calls `POST /sports/offers/apply/{offerId}` if `status == 1` (Available) and no dynamic form/fees block auto-submission. | • UniBE `id_token`s are short-lived and BetterIlias does not hold a refresh token.<br>• Frequent polling from a shared server IP risks hitting UniBE rate limits and BetterIlias's `OutboundBudget`. |
| **2. Phone-Side Notification Trigger** | Keep the official UniBE app subscribed via `aboFreePlaces/{offerId}`, and use an Android notification listener / automation app on the user's device to detect the UniBE push notification locally and call a BetterIlias webhook/endpoint to trigger `apply/{offerId}`. | • Reacts at push-delivery speed without continuous polling.<br>• Requires a separate Android helper/automation setup on the user's phone and a valid active session. |
