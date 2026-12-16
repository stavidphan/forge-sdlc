# Official API-Level Unit Test Specification — <CHG-ID>

- **Change ID:** `<CHG-ID>`
- **System Design:** `<SD-ID@vN>`
- **Test Design:** `<TD-ID@vN>`
- **Target Stack Profile(s):** `<python / vite / java>`

## Test Case Matrix

| Case ID | Endpoint / Component | Mapped AC | Preconditions & Fixtures | Input / Request | Expected Status & Body / State | Automated Test Function |
|---|---|---|---|---|---|---|
| UT-001 | `GET /api/...` | AC-001 | Authenticated user, seeded DB | Valid query | `200 OK`, schema matches SD, DB unchanged | `test_..._happy_path` |
| UT-002 | `GET /api/...` | AC-001 | Unauthenticated | Missing token | `401 Unauthorized` | `test_..._unauthorized` |
| UT-003 | `GET /api/...` | AC-001 | Authenticated user | Invalid payload | `400/422`, structured error | `test_..._invalid_input` |
| UT-004 | `GET /api/...` | AC-001 | Non-privileged role | Valid query | `403 Forbidden` | `test_..._forbidden` |
