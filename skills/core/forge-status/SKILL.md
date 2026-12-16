---
name: forge-status
description: Use when the user asks for current Forge SDLC status, active changes, or locked artifacts
---

# Forge Status

Run the CLI status command and present the output clearly:

```bash
.forge/bin/forge status
```

If the user asked about a specific Change ID (`CHG-xxxx`), also run:

```bash
.forge/bin/forge change show CHG-xxxx
```

Report the current state, locked artifacts, rework count, and the exact next valid command or skill.
