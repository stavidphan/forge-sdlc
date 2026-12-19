import fs from 'node:fs';
import path from 'node:path';
import AjvModule, { type ErrorObject, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import { getPackageRoot } from './paths.js';

type AjvInstance = {
  compile: (schema: Record<string, unknown>) => ValidateFunction;
};
type AjvConstructor = new (opts: { allErrors: boolean; strict: boolean }) => AjvInstance;
type AddFormatsFn = (ajv: AjvInstance) => void;

const AjvCtor = ((AjvModule as unknown as { default?: AjvConstructor }).default ??
  AjvModule) as unknown as AjvConstructor;
const addFormatsFn = ((addFormatsModule as unknown as { default?: AddFormatsFn }).default ??
  addFormatsModule) as unknown as AddFormatsFn;

const ajv = new AjvCtor({ allErrors: true, strict: false });
addFormatsFn(ajv);

const validators = new Map<string, ValidateFunction>();

function getValidator(filename: string): ValidateFunction {
  let fn = validators.get(filename);
  if (!fn) {
    const schemaPath = path.join(getPackageRoot(), 'schemas', filename);
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
    fn = ajv.compile(schema);
    validators.set(filename, fn);
  }
  return fn;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
}

function formatErrors(errors?: ErrorObject[] | null): string[] {
  return (errors ?? []).map((err) => `${err.instancePath || '/'} ${err.message ?? 'invalid'}`);
}

function validateWith(filename: string, data: unknown): SchemaValidationResult {
  const fn = getValidator(filename);
  const valid = Boolean(fn(data));
  return { valid, errors: formatErrors(fn.errors) };
}

export function validateArtifactFrontmatter(data: unknown): SchemaValidationResult {
  return validateWith('artifact.schema.json', data);
}

export function validateWikiPageFrontmatter(data: unknown): SchemaValidationResult {
  return validateWith('wiki-page.schema.json', data);
}

export function validateClaimsSidecar(data: unknown): SchemaValidationResult {
  return validateWith('claims.schema.json', data);
}

export function validateConfigData(data: unknown): SchemaValidationResult {
  return validateWith('config.schema.json', data);
}

export function validateRegistryData(data: unknown): SchemaValidationResult {
  return validateWith('registry.schema.json', data);
}

export function validateStateData(data: unknown): SchemaValidationResult {
  return validateWith('state.schema.json', data);
}
