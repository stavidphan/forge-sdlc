#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: blocks Write/Edit/MultiEdit/NotebookEdit calls
 * targeting any file registered as status='approved' in .forge/registry.yaml.
 * Exit 0 = allow, Exit 2 = block (fail-closed on parse/registry errors).
 */
import fs from 'node:fs';
import path from 'node:path';

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
  });
}

function unquoteYaml(val) {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Zero-dependency state-machine parser for .forge/registry.yaml `artifacts:` map.
 * Works even in projects without node_modules/yaml installed.
 */
function parseApprovedPaths(registryText) {
  const approved = new Set();
  const lines = registryText.split(/\r?\n/);
  let inArtifacts = false;
  let currentPath = null;
  let currentStatus = null;

  const flush = () => {
    if (currentPath && currentStatus === 'approved') {
      approved.add(currentPath);
    }
    currentPath = null;
    currentStatus = null;
  };

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.search(/\S/);

    if (indent === 0) {
      flush();
      inArtifacts = rawLine.trim() === 'artifacts:';
      continue;
    }

    if (!inArtifacts) continue;

    // Entry key at indent 2 (e.g. "  REQ-001@v1:")
    if (indent === 2 && rawLine.trim().endsWith(':')) {
      flush();
      continue;
    }

    // Entry property at indent >= 4
    if (indent >= 4) {
      const m = rawLine.trim().match(/^(path|status):\s*(.+)$/);
      if (m) {
        if (m[1] === 'path') currentPath = unquoteYaml(m[2]);
        if (m[1] === 'status') currentStatus = unquoteYaml(m[2]);
      }
    }
  }
  flush();
  return approved;
}

async function main() {
  const raw = await readStdin();
  if (!raw || !raw.trim()) process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(
      `BLOCKED by Forge Lock Guard: Invalid JSON input (${err instanceof Error ? err.message : String(err)}).\n`,
    );
    process.exit(2);
  }

  const input = payload?.tool_input ?? {};
  const filePath = input.file_path || input.path || input.notebook_path;
  if (!filePath || typeof filePath !== 'string') process.exit(0);

  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const registryPath = path.join(projectDir, '.forge', 'registry.yaml');
  if (!fs.existsSync(registryPath)) process.exit(0);

  let registryText;
  try {
    registryText = fs.readFileSync(registryPath, 'utf8');
  } catch (err) {
    process.stderr.write(
      `BLOCKED by Forge Lock Guard: Unable to read .forge/registry.yaml (${err instanceof Error ? err.message : String(err)}).\n`,
    );
    process.exit(2);
  }

  const approvedPaths = parseApprovedPaths(registryText);
  const relPosix = path.relative(projectDir, path.resolve(projectDir, filePath)).split(path.sep).join('/');

  if (approvedPaths.has(relPosix)) {
    process.stderr.write(
      `BLOCKED by Forge Lock Guard: "${relPosix}" is an APPROVED immutable artifact.\n` +
        `Never edit approved artifacts directly. Create a new Change Record instead:\n` +
        `  forge change new "<title>" --supersedes <ARTIFACT-KEY>\n`,
    );
    process.exit(2);
  }

  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(
    `BLOCKED by Forge Lock Guard: Unexpected error (${err instanceof Error ? err.message : String(err)}).\n`,
  );
  process.exit(2);
});
