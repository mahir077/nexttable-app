# Foodpanda (Delivery Hero) Integration — Guide

## সত্যি কথাটা আগে

Foodpanda-র **কোনো public self-serve API নেই**। POS integration পেতে
হলে Delivery Hero-র partner programme দিয়ে যেতে হয়:

1. Foodpanda Bangladesh-এর local team / account manager-এর সাথে যোগাযোগ
   করে POS integration-এর আগ্রহ জানানো
2. NDA সই
3. Credential request (PGP key সহ) — staging credentials পাওয়া
4. Staging-এ test vendor দিয়ে end-to-end test
5. Pilot outlet → তারপর rollout

Bangladesh এই programme-এ officially supported (APAC)।
Docs: integration.foodpanda.com · developers.deliveryhero.com/documentation/pos.html

**বিকল্প (দ্রুত) পথ:** aggregator — Deliverect বা HubRise (HubRise
Bangladesh list করে, তবে ওদের bridge-এ menu sync নেই)। Aggregator
নিলে এই একই adapter layer-এর শুধু endpoint/credential বদলাবে।

## এই pack-এ যা তৈরি হলো (approval ছাড়াই চলে)

| অংশ | অবস্থা |
|---|---|
| Order গ্রহণ (webhook) | ✅ তৈরি — `POST /api/integrations/foodpanda/orders` |
| Duplicate order আটকানো | ✅ DB unique index + route-level check — একই order দুবার আসবে না |
| Signature যাচাই | ✅ HMAC-SHA256 (`x-dh-signature`) |
| Order Kitchen-এ দেখানো | ✅ 🐼 FOODPANDA badge সহ, সাধারণ order-এর মতোই flow |
| Menu export | ✅ Settings → Integrations থেকে JSON download (portal upload/aggregator onboarding-এ ব্যবহারযোগ্য) |
| Menu item mapping | ✅ `channel_menu_map` — Foodpanda item id ↔ আমাদের menu item |
| Status ফেরত পাঠানো | 🕐 Queue তৈরি — kitchen status বদলালেই `integration_outbox`-এ event জমে; credentials পেলেই dispatch endpoint পাঠাবে |
| Item availability sync | 🕐 একইভাবে queue হয় |

## Setup (আজই করা যায়)

1. Migration **013** চালান live Supabase-এ।
2. Deploy করুন।
3. **Settings → 🐼 Integrations**:
   - Vendor/Remote ID বসান (Foodpanda দিলে; testing-এর জন্য যেকোনো মান)
   - Webhook secret বসান (একটা শক্ত random string — Foodpanda-র সাথে
     share করতে হবে যাতে ওরা signature পাঠাতে পারে)
   - Channel enable করুন
   - Webhook URL টা দেখে নিন — এটাই Foodpanda/aggregator-কে দিতে হবে

## Local test (Foodpanda ছাড়াই পুরো flow যাচাই)

Deploy-এর পর Integrations tab-এ সাময়িকভাবে **"Allow unsigned
webhooks"** চালু করে (অথবা secret দিয়ে signature পাঠিয়ে) এই
payload পাঠান:

```bash
curl -X POST "https://YOUR-SITE/api/integrations/foodpanda/orders?remote_id=VEND-1" \
  -H "Content-Type: application/json" \
  -d '{
    "order": {
      "id": "TEST-1001",
      "vendorCode": "VEND-1",
      "customer": { "name": "Test Customer", "phone": "01700000000" },
      "deliveryAddress": "Dhanmondi, Dhaka",
      "items": [
        { "remoteId": "FP-ITEM-1", "name": "Burger", "quantity": 2, "unitPrice": 250 }
      ],
      "total": 500
    }
  }'
```

সফল হলে Kitchen-এ 🐼 badge সহ order টা দেখা যাবে। একই payload
আবার পাঠালে `duplicate: true` আসবে, দ্বিতীয় order তৈরি হবে না।
**Test শেষে "Allow unsigned" অবশ্যই বন্ধ করে দিন।**

## Approval পাওয়ার পর বাকি কাজ (ছোট)

1. Delivery Hero staging credentials দিলে `channel_settings.config`-এ
   `api_base`, `api_username`, `api_secret` বসানো (config route/DB দিয়ে)
2. Staging docs অনুযায়ী dispatch endpoint-এর login/status URL
   final-shape মেলানো (এখন documented shape-এ সাজানো আছে)
3. ওদের test vendor দিয়ে end-to-end test → pilot
