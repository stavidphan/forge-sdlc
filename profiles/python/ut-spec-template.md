# Official API-Level Unit Test Specification (Python / FastAPI) — <CHG-ID>

- **Change ID:** `<CHG-ID>`
- **System Design:** `<SD-ID@vN>`
- **Test Design:** `<TD-ID@vN>`
- **Runner:** `pytest tests/api -v` (with `httpx` / `TestClient`)

## Test Case Matrix

| Case ID | Endpoint | Mapped AC | Fixtures / Auth | Request | Expected Status & Assertions | Test Function |
|---|---|---|---|---|---|---|
| UT-001 | `GET /api/...` | AC-001 | Authenticated user, seeded DB | Valid query | `200 OK`, Pydantic schema match | `test_..._happy_path` |
| UT-002 | `GET /api/...` | AC-001 | No token | Valid query | `401 Unauthorized` | `test_..._unauthorized` |
| UT-003 | `GET /api/...` | AC-001 | Authenticated user | Invalid params | `422 Unprocessable Entity` | `test_..._validation_error` |
| UT-004 | `GET /api/...` | AC-001 | Non-privileged role | Valid query | `403 Forbidden` | `test_..._forbidden` |
