---
name: forge-verify
description: Use when checking integrity of approved Forge artifacts or diagnosing hash mismatch errors
---

# Forge Verify

Run the deterministic integrity verifier:

```bash
.forge/bin/forge verify
```

- **Exit 0:** Report the exact count of verified approved artifacts.
- **Exit 1:** Report every mismatched or missing artifact verbatim. Do NOT silently re-lock tampered files. Explain that the user must either revert the unintended edit or create a Change Record (`/forge-change "<title>" --supersedes <ID@vN>`).
