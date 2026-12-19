# Unified External Software Integration API — Client Guide

## Overview

This single unified API allows any external software (clinics, hospitals, schools, gyms, salons, ERPs) to push contacts—along with optional appointments, memberships, and payment invoices—into your WhatsApp CRM workspace. Contacts are saved directly to your tenant's **Contacts** directory with `Consent_Pending` without creating Leads or triggering automated WhatsApp messages.

---

## Endpoint

- **Method:** `POST`
- **URL:** `<BASE_URL>/api/v1/external/contacts`
- **Interactive OpenAPI Docs:** `<BASE_URL>/api/docs`

---

## Authentication & Headers

| Header | Required | Value |
| :--- | :--- | :--- |
| `Content-Type` | Yes | `application/json` |
| `X-API-Key` | Yes | `wcrm_live_<your_api_key>` |

Your API key is bound to your CRM workspace (`customerId`). Never expose it in public browser code or pass `customerId` in the request body.

---

## Request Format

- **Batch size:** 1 to 500 contacts per request.
- **Required fields per contact:** `name`, `phone` only.
- **All other fields & nested arrays (`appointments`, `memberships`, `payments`) are optional.**
- **Phone format:** E.164 with country code (7–15 digits, e.g. `+919876543210`).

### Contact Fields

| Field | Required | Type | Notes |
| :--- | :--- | :--- | :--- |
| `name` | Yes | string (1–191) | Full name |
| `phone` | Yes | string (6–32) | Normalized to E.164; tenant-scoped match key |
| `email` | No | email string | Contact email |
| `organization` | No | string (1–191) | Stored in `Contact.companyName` |
| `label` | No | string (1–64) | Generic tag (e.g. `Patient`, `Student`, `VIP`) |
| `source` | No | string (1–64) | Source software name |
| `externalId` | No | string (1–128) | External system contact ID |
| `dateOfBirth` | No | `YYYY-MM-DD` | Valid ISO date |
| `description` | No | string (<= 2000) | Generic notes/description |
| `preferredLanguage` | No | string (2–16) | e.g. `en`, `hi` |
| `timezone` | No | string (2–64) | e.g. `Asia/Kolkata` |
| `address` | No | string (<= 512) | Freeform address |

### Nested `appointments[]` (Optional)

| Field | Required | Type / Enum |
| :--- | :--- | :--- |
| `externalId` | Yes | string (1–128), tenant-scoped upsert key |
| `bookingId` | No | string (1–128) |
| `serviceName` | Yes | string (1–128) |
| `appointmentDate` | Yes | `YYYY-MM-DD` |
| `appointmentTime` | Yes | `HH:MM` (24-hour) |
| `staffName` | No | string (1–191) |
| `location` | No | string (1–191) |
| `status` | No | `SCHEDULED`, `CONFIRMED`, `COMPLETED`, `MISSED`, `NO_SHOW`, `RESCHEDULED`, `CANCELLED` |

### Nested `memberships[]` (Optional)

| Field | Required | Type / Enum |
| :--- | :--- | :--- |
| `externalId` | Yes | string (1–128), tenant-scoped upsert key |
| `planName` | Yes | string (1–191) |
| `startDate` | No | `YYYY-MM-DD` |
| `expiryDate` | No | `YYYY-MM-DD` |
| `status` | No | `ACTIVE`, `EXPIRED`, `CANCELLED`, `PENDING` |

### Nested `payments[]` (Optional)

| Field | Required | Type / Enum |
| :--- | :--- | :--- |
| `externalId` | Yes | string (1–128), tenant-scoped upsert key |
| `invoiceNo` | No | string (1–64); defaults to `externalId` |
| `amount` | Yes | non-negative number |
| `currency` | No | string (3–16), default `INR` |
| `dueDate` | Yes | `YYYY-MM-DD` |
| `paymentLink` | No | `http://` or `https://` URL |
| `status` | No | `PENDING`, `PAID`, `PARTIALLY_PAID`, `OVERDUE` |

### Full Example Request

```json
{
  "contacts": [
    {
      "name": "Rahul Sharma",
      "phone": "+919876543210",
      "email": "rahul@example.com",
      "organization": "ABC Clinic",
      "label": "Patient",
      "source": "Clinic Software",
      "externalId": "PAT-1001",
      "dateOfBirth": "1995-05-12",
      "description": "Regular patient",
      "preferredLanguage": "en",
      "timezone": "Asia/Kolkata",
      "address": "Indore, Madhya Pradesh",
      "appointments": [
        {
          "externalId": "APT-501",
          "bookingId": "BK-501",
          "serviceName": "Dental Checkup",
          "appointmentDate": "2026-12-22",
          "appointmentTime": "10:30",
          "staffName": "Dr. Sharma",
          "location": "Branch A",
          "status": "CONFIRMED"
        }
      ],
      "memberships": [
        {
          "externalId": "MEM-101",
          "planName": "Premium",
          "startDate": "2026-12-01",
          "expiryDate": "2027-12-01",
          "status": "ACTIVE"
        }
      ],
      "payments": [
        {
          "externalId": "PAY-201",
          "invoiceNo": "INV-1001",
          "amount": 2500,
          "currency": "INR",
          "dueDate": "2026-12-25",
          "paymentLink": "https://example.com/pay/1001",
          "status": "PENDING"
        }
      ]
    }
  ]
}
```

---

## Upsert & Idempotency Behavior

- **Contacts:** Matched within your tenant by normalized `phone`. Existing contacts update only explicitly provided fields; omitted fields, `consentStatus`, `leadId`, and `assignedTo` are preserved.
- **Nested Records:** Upserted within your tenant by `externalId` (`(customerId, externalAppointmentId)` for appointments, `(customerId, externalId)` for memberships, `(customerId, externalId | invoiceNumber)` for payments).
- **Non-Destructive:** Omitting or sending empty `appointments`, `memberships`, or `payments` arrays never deletes existing records.

---

## Responses

### Success (`201 Created` or `200 OK`)

```json
{
  "success": true,
  "data": {
    "success": true,
    "syncLogId": "550e8400-e29b-41d4-a716-446655440000",
    "totalReceived": 1,
    "created": 1,
    "updated": 0,
    "failed": 0,
    "nestedSummary": {
      "appointmentsUpserted": 1,
      "membershipsUpserted": 1,
      "paymentsUpserted": 1
    },
    "errors": []
  }
}
```

### Error Responses
- `400 Bad Request`: Invalid envelope (empty `contacts`, > 500 items, extra envelope keys).
- `401 Unauthorized`: Missing, invalid, or revoked `X-API-Key`.
- `429 Too Many Requests`: Exceeded 60 requests/minute per workspace.
