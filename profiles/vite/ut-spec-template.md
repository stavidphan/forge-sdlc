# Official Integration / API-Contract Test Specification (Vite / Frontend) — <CHG-ID>

- **Change ID:** `<CHG-ID>`
- **System Design:** `<SD-ID@vN>`
- **Test Design:** `<TD-ID@vN>`
- **Runner:** `npx vitest run tests/integration`

## Test Case Matrix

| Case ID | Component / Flow | Mapped AC | Mocked / Contract State | User Action | Expected DOM & API Call | Test Function |
|---|---|---|---|---|---|---|
| UT-001 | `<Component>` | AC-001 | 200 API response | Click action | Correct request payload, success UI | `renders happy path` |
| UT-002 | `<Component>` | AC-001 | 401/403 API error | Click action | Redirect / permission error banner | `handles unauthorized` |
| UT-003 | `<Component>` | AC-001 | 400/422 API error | Invalid input | Inline validation error rendered | `shows validation error` |
| UT-004 | `<Component>` | AC-001 | Loading / Empty | Mount | Loading spinner, empty state | `renders loading and empty states` |
