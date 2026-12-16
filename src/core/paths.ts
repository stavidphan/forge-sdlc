import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolves the root directory of the forge-sdlc package whether running from src/ or dist/.
 */
export function getPackageRoot(): string {
  let current = __dirname;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(current, 'package.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(__dirname, '../..');
}

export function getPackageVersion(): string {
  const pkgPath = path.join(getPackageRoot(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
  return pkg.version ?? '0.1.0';
}

export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function getForgeDir(projectDir: string): string {
  return path.join(projectDir, '.forge');
}

export function getConfigPath(projectDir: string): string {
  return path.join(getForgeDir(projectDir), 'config.yaml');
}

export function getRegistryPath(projectDir: string): string {
  return path.join(getForgeDir(projectDir), 'registry.yaml');
}

export function getManifestPath(projectDir: string): string {
  return path.join(getForgeDir(projectDir), 'manifest.json');
}

export function getRunsDir(projectDir: string): string {
  return path.join(getForgeDir(projectDir), 'runs');
}

export function getRunDir(projectDir: string, changeId: string): string {
  return path.join(getRunsDir(projectDir), changeId);
}

export function getStatePath(projectDir: string, changeId: string): string {
  return path.join(getRunDir(projectDir, changeId), 'state.yaml');
}

export function getWikiDir(projectDir: string): string {
  return path.join(projectDir, 'wiki');
}

export function getWikiCurrentDir(projectDir: string): string {
  return path.join(getWikiDir(projectDir), 'current');
}

export function getWikiArtifactsDir(projectDir: string): string {
  return path.join(getWikiDir(projectDir), 'artifacts');
}

export function getWikiChangesDir(projectDir: string): string {
  return path.join(getWikiDir(projectDir), 'changes');
}

export function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}
