#!/usr/bin/env bash
# Optional Git pre-commit hook to enforce Forge approved artifact immutability.
# Install via: .forge/bin/forge hooks install --git
set -euo pipefail

if [ -f ".forge/registry.yaml" ]; then
  if [ -x ".forge/bin/forge" ]; then
    .forge/bin/forge verify || {
      echo "Commit blocked: Forge detected tampering with an approved artifact."
      exit 1
    }
  else
    npx --yes forge-sdlc verify || {
      echo "Commit blocked: Forge detected tampering with an approved artifact."
      exit 1
    }
  fi
fi
