# External Contacts Push API — Client Integration Guide

## Overview

This API allows your external software to manually push customer contacts (`name` and `phone`) into your WhatsApp CRM workspace. Contacts are saved directly to your tenant's **Contacts** directory without creating Leads or triggering automated WhatsApp messages.

---

## Endpoint

- **Method:** `POST`
- **URL:** `<BASE_URL>/api/v1/external/contacts`
  - Example (Local): `http://localhost:4000/api/v1/external/contacts`
  - Example (Production): `https://<your-crm-domain>/api/v1/external/contacts`
- **Interactive OpenAPI Docs:** `<BASE_URL>/api/docs`

---

## Authentication

This endpoint uses a **Workspace API Key** (`wcrm_live_...`) generated from your WhatsApp CRM dashboard:

1. Log in as a **Customer Admin** (or **Super Admin** for the target workspace).
2. Navigate to **External Software Integrations**.
3. Click **Generate New Key** (or use an existing active key) and copy the `wcrm_live_...` secret immediately.
4. Pass the key in the `X-API-Key` HTTP header on every request.

> **Security Note:** Your API key is permanently bound to your CRM workspace/tenant. Keep it secret on your server/backend—never expose it in public browser code. You can revoke and rotate keys at any time from the dashboard.

---

## Required Headers

| Header | Required | Value |
| :--- | :--- | :--- |
| `Content-Type` | Yes | `application/json` |
| `X-API-Key` | Yes | `wcrm_live_<your_api_key>` |

---

## Request Format

### Constraints
- **Maximum batch size:** **500** contacts per request (minimum 1).
- **Allowed fields per contact:** Only `name` and `phone` are accepted. Any extra fields (such as `email`, `company`, `customerId`, etc.) on the envelope or contact object will be rejected.
- **Phone number format:** Include the country code in E.164 format (e.g., `+919876543210` or `919876543210`). Numbers must contain **7 to 15 digits** (spaces, hyphens, and parentheses are stripped during normalization). **Local numbers without a country code are not auto-prefixed**—always send the full country code.

### Example Request Body

```json
{
  "contacts": [
    {
      "name": "Rahul Sharma",
      "phone": "+919876543210"
    },
    {
      "name": "Amit Verma",
      "phone": "+919812345678"
    }
  ]
}
```

### Example `curl` Request

```bash
curl -X POST "https://<your-crm-domain>/api/v1/external/contacts" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: wcrm_live_your_api_key_here" \
  -d '{
    "contacts": [
      { "name": "Rahul Sharma", "phone": "+919876543210" },
      { "name": "Amit Verma", "phone": "+919812345678" }
    ]
  }'
```

---

## Contact Processing Behavior

- **Tenant Isolation:** Your CRM workspace is identified exclusively from `X-API-Key`.
- **New Contacts:** Created with `consentStatus = "Consent_Pending"`, `channel = "WhatsApp"`, and `source = "External Software API"`.
- **Duplicate / Existing Contacts:** If the normalized phone number already exists in your workspace, the existing contact's `name` is updated. All other existing fields (such as `consentStatus`, `assignedTo`, `leadId`, `email`, `label`) are preserved.
- **Partial Success:** Invalid contact rows do not block valid contacts in the same batch. Each invalid row is reported in `errors`.

---

## Response Examples

### Success Response (`201 Created` or `200 OK`)

```json
{
  "success": true,
  "data": {
    "success": true,
    "syncLogId": "550e8400-e29b-41d4-a716-446655440000",
    "totalReceived": 2,
    "created": 1,
    "updated": 1,
    "failed": 0,
    "errors": []
  }
}
```

### Partial Success Response (`200 OK`)

```json
{
  "success": true,
  "data": {
    "success": true,
    "syncLogId": "550e8400-e29b-41d4-a716-446655440001",
    "totalReceived": 2,
    "created": 1,
    "updated": 0,
    "failed": 1,
    "errors": [
      {
        "index": 1,
        "name": "Invalid User",
        "phone": "123",
        "error": "phone is too short"
      }
    ]
  }
}
```

### Error Responses

#### `401 Unauthorized` (Missing, invalid, or revoked API key)
```json
{
  "success": false,
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Invalid or revoked API key"
  }
}
```

#### `400 Bad Request` (Empty array, > 500 contacts, or malformed envelope)
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed"
  }
}
```

#### `429 Too Many Requests` (Rate limit: 60 requests / minute per workspace)
```json
{
  "success": false,
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Too many requests; please try again later."
  }
}
```

---

## Integration Steps for Your Developer

1. Store your `wcrm_live_...` API key in your software's secure environment/configuration.
2. Add a manual **"Sync to WhatsApp CRM"** button or export trigger in your software.
3. Collect selected contacts, format each phone number with its country code (`+<country_code><number>`), and chunk into batches of at most **500** contacts.
4. Send `POST /api/v1/external/contacts` with `X-API-Key` and `Content-Type: application/json`.
5. Check `data.failed` and `data.errors` in the response to surface any invalid rows to your operator.
6. Verify synced contacts in the **Contacts** section of WhatsApp CRM and sync history in **External Software Integrations**.
