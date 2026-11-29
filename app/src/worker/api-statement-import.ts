import { Hono } from 'hono';
import type { Env } from './types';
import { ValidationError, fail, failCaught } from './api-error';
import { BodyTooLargeError, readLimitedJson } from './limited-body';
import { acceptStatementUpload, readUploadRequestBody } from './statement-uploads';
import { presetJson } from '../shared/statement-import/presets';
import { loadStatementRuleConfig } from './rules-store';
import {
  IMPORT_UNDO_PHRASE,
  STATEMENT_IMPORT_MAX_BODY_BYTES,
  STATEMENT_IMPORT_MAX_FILE_BYTES,
  STATEMENT_IMPORT_MAX_FILES,
  STATEMENT_IMPORT_MAX_ROWS,
  type CategoryMatchField,
} from '../shared/statement-import/types';
import {
  asObject,
  categoryMode,
  commitFiles,
  commitRow,
  optionalString,
  previewFile,
  requiredString,
} from './statement-import-validation';
import {
  commitStatementImport,
  deleteCategoryRule,
  getImportBatch,
  insertCategoryRule,
  listCategoryRules,
  listImportBatches,
  patchCategoryRule,
  previewStatementImport,
  undoStatementImport,
} from './statement-import';

const statementImportApi = new Hono<{ Bindings: Env }>();

const LIMITS = {
  max_body_bytes: STATEMENT_IMPORT_MAX_BODY_BYTES,
  max_file_bytes: STATEMENT_IMPORT_MAX_FILE_BYTES,
  max_files: STATEMENT_IMPORT_MAX_FILES,
  max_rows: STATEMENT_IMPORT_MAX_ROWS,
};

async function readImportBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const raw = await readLimitedJson(request, STATEMENT_IMPORT_MAX_BODY_BYTES);
    return asObject(raw);
  } catch (error) {
    if (error instanceof BodyTooLargeError || error instanceof ValidationError && error.code === 'FILTER_TOO_LARGE') {
      throw new ValidationError('IMPORT_TOO_LARGE', { scope: 'body', limit: STATEMENT_IMPORT_MAX_BODY_BYTES });
    }
    if (error instanceof SyntaxError) throw new ValidationError('INVALID_JSON');
    throw error;
  }
}

function ruleFields(raw: Record<string, unknown>, partial: boolean) {
  const out: {
    pattern?: string;
    matchField?: CategoryMatchField;
    category?: string;
    subcategory?: string | null;
    priority?: number;
  } = {};
  if (raw.pattern !== undefined || !partial) out.pattern = requiredString(raw.pattern, 'pattern', 200);
  if (raw.match_field !== undefined || !partial) {
    const field = raw.match_field;
    if (field !== 'merchant' && field !== 'description' && field !== 'any') {
      throw new ValidationError('CATEGORY_RULE_INVALID', { field: 'match_field' });
    }
    out.matchField = field;
  }
  if (raw.category !== undefined || !partial) out.category = requiredString(raw.category, 'category', 200);
  if (raw.subcategory !== undefined) out.subcategory = optionalString(raw.subcategory, 'subcategory');
  if (raw.priority !== undefined || !partial) {
    const priority = raw.priority === undefined ? 100 : raw.priority;
    if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 1_000_000) {
      throw new ValidationError('CATEGORY_RULE_INVALID', { field: 'priority' });
    }
    out.priority = priority;
  }
  if (out.subcategory && out.category === undefined && !partial) {
    throw new ValidationError('SUBCATEGORY_REQUIRES_CATEGORY');
  }
  return out;
}

function parseId(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

statementImportApi.get('/statement-imports/presets', async (c) => {
  const { presets } = await loadStatementRuleConfig(c.env.DB);
  return c.json({
    presets: presets.map((preset) => presetJson(preset, 'd1')),
    limits: LIMITS,
  });
});

statementImportApi.get('/statement-imports', async (c) => {
  const batches = await listImportBatches(c.env.DB);
  return c.json({ batches });
});

statementImportApi.get('/statement-imports/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (id === null) return fail(c, 'IMPORT_BATCH_NOT_FOUND', 404);
  const found = await getImportBatch(c.env.DB, id);
  if (!found) return fail(c, 'IMPORT_BATCH_NOT_FOUND', 404);
  return c.json(found);
});

statementImportApi.put('/statement-imports/uploads/:token', async (c) => {
  try {
    const token = decodeURIComponent(c.req.param('token'));
    const bytes = await readUploadRequestBody(c.req.raw);
    const stored = await acceptStatementUpload(c.env.DB, c.env.SESSION_SECRET, token, bytes);
    return c.json(stored, 201);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return fail(c, 'IMPORT_TOO_LARGE', 400, { scope: 'file', limit: STATEMENT_IMPORT_MAX_FILE_BYTES });
    }
    if (error instanceof ValidationError) return failCaught(c, error);
    throw error;
  }
});

statementImportApi.post('/statement-imports/preview', async (c) => {
  try {
    const body = await readImportBody(c.req.raw);
    const mode = categoryMode(body.category_mode);
    if (!Array.isArray(body.files)) throw new ValidationError('IMPORT_FILE_INVALID', { filename: 'files', detail: 'files must be an array' });
    if (body.files.length > STATEMENT_IMPORT_MAX_FILES) {
      throw new ValidationError('IMPORT_TOO_LARGE', { scope: 'files', limit: STATEMENT_IMPORT_MAX_FILES });
    }
    const files = body.files.map((file, index) => previewFile(file, index));
    const preview = await previewStatementImport(c.env.DB, mode, files);
    return c.json({ ...preview, limits: LIMITS });
  } catch (error) {
    if (error instanceof ValidationError) return failCaught(c, error);
    throw error;
  }
});

statementImportApi.post('/statement-imports', async (c) => {
  try {
    const body = await readImportBody(c.req.raw);
    const idempotencyKey = requiredString(body.idempotency_key, 'idempotency_key', 200);
    const mode = categoryMode(body.category_mode);
    if (!Array.isArray(body.rows)) throw new ValidationError('IMPORT_ROW_INVALID', { field: 'rows' });
    if (body.rows.length > STATEMENT_IMPORT_MAX_ROWS) {
      throw new ValidationError('IMPORT_TOO_LARGE', { scope: 'rows', limit: STATEMENT_IMPORT_MAX_ROWS });
    }
    const fileCount = body.file_count === undefined ? 0 : body.file_count;
    if (typeof fileCount !== 'number' || !Number.isInteger(fileCount) || fileCount < 0 || fileCount > STATEMENT_IMPORT_MAX_FILES) {
      throw new ValidationError('IMPORT_TOO_LARGE', { scope: 'files', limit: STATEMENT_IMPORT_MAX_FILES });
    }
    const rows = body.rows.map((row) => commitRow(row));
    const files = commitFiles(body.files);
    const result = await commitStatementImport(c.env.DB, {
      idempotencyKey,
      categoryMode: mode,
      fileCount,
      filesJson: files === null ? null : JSON.stringify(files),
      rows,
    });
    return c.json(result, result.written ? 201 : 200);
  } catch (error) {
    if (error instanceof ValidationError) return failCaught(c, error);
    throw error;
  }
});

statementImportApi.post('/statement-imports/:id/undo', async (c) => {
  try {
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 'IMPORT_BATCH_NOT_FOUND', 404);
    const body = await readImportBody(c.req.raw);
    if (body.confirm !== true) throw new ValidationError('IMPORT_UNDO_CONFIRM_REQUIRED');
    if (body.phrase !== IMPORT_UNDO_PHRASE) throw new ValidationError('IMPORT_UNDO_PHRASE_REQUIRED');
    const result = await undoStatementImport(c.env.DB, id);
    return c.json(result);
  } catch (error) {
    if (error instanceof ValidationError) return failCaught(c, error);
    throw error;
  }
});

statementImportApi.get('/category-rules', async (c) => {
  return c.json({ rules: await listCategoryRules(c.env.DB) });
});

statementImportApi.post('/category-rules', async (c) => {
  try {
    const body = await readImportBody(c.req.raw);
    const fields = ruleFields(body, false);
    const rule = await insertCategoryRule(c.env.DB, {
      pattern: fields.pattern!,
      matchField: fields.matchField!,
      category: fields.category!,
      subcategory: fields.subcategory ?? null,
      priority: fields.priority ?? 100,
    });
    return c.json({ rule }, 201);
  } catch (error) {
    if (error instanceof ValidationError) return failCaught(c, error);
    throw error;
  }
});

statementImportApi.patch('/category-rules/:id', async (c) => {
  try {
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 'CATEGORY_RULE_NOT_FOUND', 404);
    const body = await readImportBody(c.req.raw);
    const fields = ruleFields(body, true);
    if (Object.keys(fields).length === 0) throw new ValidationError('NO_PATCH_FIELDS');
    const rule = await patchCategoryRule(c.env.DB, id, fields);
    return c.json({ rule });
  } catch (error) {
    if (error instanceof ValidationError) return failCaught(c, error);
    throw error;
  }
});

statementImportApi.delete('/category-rules/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (id === null) return fail(c, 'CATEGORY_RULE_NOT_FOUND', 404);
  const removed = await deleteCategoryRule(c.env.DB, id);
  if (!removed) return fail(c, 'CATEGORY_RULE_NOT_FOUND', 404);
  return c.body(null, 204);
});

export default statementImportApi;
