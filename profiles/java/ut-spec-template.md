# Official API-Level Unit Test Specification (Java / Spring Boot) — <CHG-ID>

- **Change ID:** `<CHG-ID>`
- **System Design:** `<SD-ID@vN>`
- **Test Design:** `<TD-ID@vN>`
- **Runner:** `mvn test -Dtest=*ApiTest,*ControllerTest` or `./gradlew test --tests "*ApiTest"`

## Test Case Matrix

| Case ID | Endpoint / Controller | Mapped AC | Security / Test Slice | Request | Expected Status & JSONPath | Test Method |
|---|---|---|---|---|---|---|
| UT-001 | `GET /api/...` | AC-001 | `@WebMvcTest` + valid JWT | Valid DTO/params | `200 OK`, JSONPath fields match SD | `shouldReturnOkWhenValid` |
| UT-002 | `GET /api/...` | AC-001 | Unauthenticated | Valid params | `401 Unauthorized` | `shouldReturn401WhenUnauthenticated` |
| UT-003 | `POST /api/...` | AC-001 | Authenticated | Invalid `@Valid` DTO | `400 Bad Request` | `shouldReturn400WhenInvalidPayload` |
| UT-004 | `GET /api/...` | AC-001 | Role `USER` (requires `ADMIN`) | Valid params | `403 Forbidden` | `shouldReturn403WhenForbidden` |
