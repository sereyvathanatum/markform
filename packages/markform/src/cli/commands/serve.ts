/**
 * Serve command - Serve a form as a web page for browsing.
 *
 * Starts an HTTP server that renders the form as interactive HTML.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Command } from 'commander';

import { existsSync } from 'node:fs';
import { readFile as readFileAsync, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';

import pc from 'picocolors';
import YAML from 'yaml';

import { applyPatches } from '../../engine/apply.js';
import { parseForm } from '../../engine/parse.js';
import { formToJsonSchema } from '../../engine/jsonSchema.js';
import { serializeForm, serializeReport } from '../../engine/serialize.js';
import type { FillRecord } from '../../harness/fillRecord.js';
import { toNotesArray, toStructuredValues } from '../lib/exportHelpers.js';
import {
  DEFAULT_PORT,
  deriveFillRecordPath,
  detectFileType,
  type FileType,
} from '../../settings.js';
import type {
  CheckboxesField,
  CheckboxesValue,
  DateField,
  DocumentationBlock,
  Field,
  FieldGroup,
  FieldValue,
  MultiSelectField,
  MultiSelectValue,
  NumberField,
  Patch,
  ParsedForm,
  SingleSelectField,
  SingleSelectValue,
  StringField,
  StringListField,
  TableField,
  TableValue,
  UrlField,
  UrlListField,
  YearField,
} from '../../engine/coreTypes.js';
import {
  type CommandContext,
  getCommandContext,
  logError,
  logInfo,
  logVerbose,
  readFile,
  writeFile,
} from '../lib/shared.js';
import { generateVersionedPath } from '../lib/versioning.js';
import { escapeHtml } from '../../render/renderUtils.js';
import {
  renderDocBlocksHtml,
  renderViewContent,
  renderSourceContent,
  renderMarkdownContent,
  renderYamlContent,
  renderJsonContent,
  highlightYamlValue,
} from '../../render/contentRenderers.js';
import { renderFillRecordContent } from '../../render/fillRecordRenderer.js';

const LOOPBACK = '127.0.0.1';
const PAGE_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  'sandbox allow-scripts allow-forms allow-same-origin',
].join('; ');

/** Image types the server returns from the served file's folder, by extension. */
const LOCAL_IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.apng': 'image/apng',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

/** Questions per page in the Edit tab; longer forms get a pager. */
export const FORM_PAGE_SIZE = 20;

/** Policy for image responses; stops scripts in an SVG opened on its own. */
const IMAGE_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

// =============================================================================
// Tab Configuration
// =============================================================================

/** Represents a tab for navigation */
export interface Tab {
  id: 'view' | 'form' | 'source' | 'report' | 'values' | 'schema' | 'fill-record';
  label: string;
  path: string | null; // Source file path (for source tab) or null for dynamically generated
}

/**
 * Build tabs for a form file.
 * All tabs are always present - content is generated dynamically from the form.
 * Tab order: Edit, Form, Report, Source, Values, Schema, Fill Record (if sidecar exists)
 */
export function buildFormTabs(formPath: string): Tab[] {
  const tabs: Tab[] = [
    { id: 'form', label: 'Edit', path: formPath }, // Interactive editor
    { id: 'view', label: 'Form', path: null }, // Rendered form view
    { id: 'report', label: 'Report', path: null }, // Clean report (no instructions)
    { id: 'source', label: 'Source', path: formPath }, // Form source
    { id: 'values', label: 'Values', path: null }, // Exported values as YAML
    { id: 'schema', label: 'Schema', path: null }, // JSON Schema
  ];

  // Add Fill Record tab if sidecar file exists
  const sidecarPath = deriveFillRecordPath(formPath);
  if (existsSync(sidecarPath)) {
    tabs.push({ id: 'fill-record', label: 'Fill Record', path: sidecarPath });
  }

  return tabs;
}

/**
 * Register the serve command.
 */
export function registerServeCommand(program: Command): void {
  program
    .command('serve <file>')
    .description('Serve a file as a web page (forms are interactive, others are read-only)')
    .option('-p, --port <port>', 'Port to serve on', String(DEFAULT_PORT))
    .option('--no-open', 'Compatibility option (the browser is opened manually)')
    .action(async (file: string, options: { port?: string }, cmd: Command) => {
      const ctx = getCommandContext(cmd);
      const port = parseInt(options.port ?? String(DEFAULT_PORT), 10);
      const filePath = resolve(file);
      const fileType = detectFileType(filePath);

      try {
        logVerbose(ctx, `Reading file: ${filePath}`);
        const content = await readFile(filePath);

        // For form files, parse and track state
        let form: ParsedForm | null = null;
        if (fileType === 'form') {
          form = parseForm(content);
        }

        // Build tabs for form files (all tabs are generated dynamically)
        const tabs = fileType === 'form' ? buildFormTabs(filePath) : null;

        // Start the server
        const server = createServer((req: IncomingMessage, res: ServerResponse) => {
          res.setHeader('Content-Security-Policy', PAGE_SECURITY_POLICY);
          res.setHeader('X-DNS-Prefetch-Control', 'off');
          handleRequest(req, res, filePath, fileType, form, ctx, tabs, (updatedForm) => {
            form = updatedForm;
          }).catch((err) => {
            console.error('Request error:', err);
            res.writeHead(500);
            res.end('Internal Server Error');
          });
        });

        const listenerFd = process.env.MARKFORM_LOOPBACK_FD;
        const listenOptions =
          listenerFd === undefined ? { host: LOOPBACK, port } : { fd: Number(listenerFd) };
        server.listen(listenOptions, () => {
          const address = server.address();
          if (!address || typeof address === 'string' || address.address !== LOOPBACK) {
            server.close();
            logError('Expected a loopback TCP listener.');
            process.exitCode = 1;
            return;
          }
          const url = `http://${LOOPBACK}:${address.port}`;
          const typeLabel =
            fileType === 'form' ? 'Form' : fileType === 'unknown' ? 'File' : fileType.toUpperCase();
          logInfo(ctx, pc.green(`\n✓ ${typeLabel} server running at ${pc.bold(url)}\n`));
          logInfo(ctx, pc.dim('Press Ctrl+C to stop\n'));
        });

        // Handle graceful shutdown
        process.on('SIGINT', () => {
          logInfo(ctx, '\nShutting down server...');
          server.close();
          process.exit(0);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError(message);
        process.exit(1);
      }
    });
}

/**
 * Handle HTTP requests.
 * Dispatches to appropriate renderer based on file type.
 */
async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  fileType: FileType,
  form: ParsedForm | null,
  ctx: CommandContext,
  tabs: Tab[] | null,
  updateForm: (form: ParsedForm) => void,
): Promise<void> {
  const url = req.url ?? '/';

  // Handle tab content requests for form files with tabs
  if (req.method === 'GET' && url.startsWith('/tab/') && tabs && tabs.length > 1) {
    const tabId = url.slice(5) as Tab['id'];
    const tab = tabs.find((t) => t.id === tabId);

    // Handle special tabs that need the parsed form or source content
    if (tabId === 'view' && form) {
      const html = renderViewContent(form);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (tabId === 'source' && tab?.path) {
      const content = await readFileAsync(tab.path, 'utf-8');
      const html = renderSourceContent(content);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // Report tab - generate dynamically from form
    if (tabId === 'report' && form) {
      const reportContent = serializeReport(form);
      const html = renderMarkdownContent(reportContent);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // Values tab - generate dynamically from form
    if (tabId === 'values' && form) {
      const values = toStructuredValues(form);
      const notes = toNotesArray(form);
      const exportData = {
        values,
        ...(notes.length > 0 && { notes }),
      };
      const yamlContent = YAML.stringify(exportData);
      const html = renderYamlContent(yamlContent);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // Schema tab - generate dynamically from form
    if (tabId === 'schema' && form) {
      const result = formToJsonSchema(form);
      const jsonContent = JSON.stringify(result.schema, null, 2);
      const html = renderJsonContent(jsonContent);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // Fill Record tab - load and render fill record sidecar
    if (tabId === 'fill-record' && tab?.path) {
      try {
        const content = await readFileAsync(tab.path, 'utf-8');
        const fillRecord = JSON.parse(content) as FillRecord;
        const html = renderFillRecordContent(fillRecord);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`Error loading fill record: ${message}`);
        return;
      }
    }

    res.writeHead(404);
    res.end('Tab not found');
    return;
  }

  if (req.method === 'GET' && url === '/') {
    // Dispatch to appropriate renderer based on file type
    if (fileType === 'form' && form) {
      const html = renderFormHtml(form, tabs);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (fileType === 'raw' || fileType === 'report') {
      const content = await readFileAsync(filePath, 'utf-8');
      const html = renderMarkdownHtml(content, basename(filePath));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (fileType === 'yaml') {
      const content = await readFileAsync(filePath, 'utf-8');
      const html = renderYamlHtml(content, basename(filePath));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (fileType === 'json' || fileType === 'schema') {
      const content = await readFileAsync(filePath, 'utf-8');
      const html = renderJsonHtml(content, basename(filePath));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else {
      // Unknown file type - show as plain text
      const content = await readFileAsync(filePath, 'utf-8');
      const html = renderPlainTextHtml(content, basename(filePath));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    }
  } else if (req.method === 'POST' && url === '/save' && fileType === 'form' && form) {
    // Save the form to a new versioned file
    await handleSave(req, res, form, filePath, ctx, updateForm);
  } else if (url === '/api/form' && form) {
    // API endpoint for form data
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema: form.schema }));
  } else {
    // Images referenced by relative paths in doc blocks, e.g. ![Plan](images/plan.png)
    const image = req.method === 'GET' ? await resolveLocalImage(dirname(filePath), url) : null;
    if (image) {
      const body = await readFileAsync(image.path);
      res.setHeader('Content-Security-Policy', IMAGE_SECURITY_POLICY);
      res.writeHead(200, {
        'Content-Type': image.contentType,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  }
}

/** Whether `target` is strictly inside directory `base`. */
function isInsideDirectory(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve a request URL to an image file inside the served file's folder.
 * Returns null for other file types, missing files, and paths (or symlinks)
 * that lead outside the folder.
 * @public Exported for testing.
 */
export async function resolveLocalImage(
  baseDir: string,
  url: string,
): Promise<{ path: string; contentType: string } | null> {
  const pathname = url.split(/[?#]/, 1)[0] ?? '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const contentType = LOCAL_IMAGE_TYPES[extname(decoded).toLowerCase()];
  if (!contentType || decoded.includes('\0')) {
    return null;
  }
  const candidate = resolve(baseDir, `.${decoded}`);
  if (!isInsideDirectory(resolve(baseDir), candidate)) {
    return null;
  }
  try {
    const [realBase, realFile] = await Promise.all([realpath(baseDir), realpath(candidate)]);
    if (!isInsideDirectory(realBase, realFile)) {
      return null;
    }
    const info = await stat(realFile);
    return info.isFile() ? { path: realFile, contentType } : null;
  } catch {
    return null;
  }
}

/**
 * Parse form body data.
 */
function parseFormBody(body: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  const params = new URLSearchParams(body);

  for (const [key, value] of params) {
    const existing = result[key];
    if (existing !== undefined) {
      if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        result[key] = [existing, value];
      }
    } else {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Convert form data to patches.
 */
function formDataToPatches(formData: Record<string, string | string[]>, form: ParsedForm): Patch[] {
  const patches: Patch[] = [];
  const fields = form.schema.groups.flatMap((g) => g.children);

  for (const field of fields) {
    const fieldId = field.id;

    // Check if this field was explicitly skipped
    const skipKey = `__skip__${fieldId}`;
    if (formData[skipKey] === '1' && !field.required) {
      patches.push({ op: 'skip_field', fieldId, role: 'user' });
      continue; // Don't process other patches for this field
    }

    switch (field.kind) {
      case 'string': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value.trim() !== '') {
          patches.push({ op: 'set_string', fieldId, value: value.trim() });
        } else if (!value || (typeof value === 'string' && value.trim() === '')) {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'number': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value.trim() !== '') {
          const num = parseFloat(value);
          if (!isNaN(num)) {
            patches.push({ op: 'set_number', fieldId, value: num });
          }
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'string_list': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value.trim() !== '') {
          const items = value
            .split('\n')
            .map((s) => s.trim())
            .filter((s) => s !== '');
          if (items.length > 0) {
            patches.push({ op: 'set_string_list', fieldId, value: items });
          } else {
            patches.push({ op: 'clear_field', fieldId });
          }
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'single_select': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value !== '') {
          patches.push({ op: 'set_single_select', fieldId, value });
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'multi_select': {
        const value = formData[fieldId];
        const selected = Array.isArray(value) ? value : value ? [value] : [];
        if (selected.length > 0 && selected[0] !== '') {
          patches.push({ op: 'set_multi_select', fieldId, value: selected });
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'checkboxes': {
        const mode = field.checkboxMode ?? 'multi';

        if (mode === 'simple') {
          // Simple mode: checkboxes send their value when checked
          const value = formData[fieldId];
          const checked = Array.isArray(value) ? value : value ? [value] : [];

          const checkboxValues: Record<string, 'done' | 'todo'> = {};
          for (const opt of field.options) {
            checkboxValues[opt.id] = checked.includes(opt.id) ? 'done' : 'todo';
          }
          patches.push({ op: 'set_checkboxes', fieldId, value: checkboxValues });
        } else {
          // Multi or explicit mode: each option has its own select
          const values: Record<string, string> = {};
          for (const opt of field.options) {
            const selectName = `${fieldId}.${opt.id}`;
            const selectValue = formData[selectName];
            if (typeof selectValue === 'string' && selectValue !== '') {
              values[opt.id] = selectValue;
            }
          }
          if (Object.keys(values).length > 0) {
            patches.push({
              op: 'set_checkboxes',
              fieldId,
              value: values as Record<
                string,
                'todo' | 'done' | 'active' | 'incomplete' | 'na' | 'yes' | 'no' | 'unfilled'
              >,
            });
          }
        }
        break;
      }

      case 'url': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value.trim() !== '') {
          patches.push({ op: 'set_url', fieldId, value: value.trim() });
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'url_list': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value.trim() !== '') {
          const items = value
            .split('\n')
            .map((s) => s.trim())
            .filter((s) => s !== '');
          if (items.length > 0) {
            patches.push({ op: 'set_url_list', fieldId, value: items });
          } else {
            patches.push({ op: 'clear_field', fieldId });
          }
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'date': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value.trim() !== '') {
          patches.push({ op: 'set_date', fieldId, value: value.trim() });
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'year': {
        const value = formData[fieldId];
        if (typeof value === 'string' && value.trim() !== '') {
          const num = parseInt(value, 10);
          if (!isNaN(num)) {
            patches.push({ op: 'set_year', fieldId, value: num });
          }
        } else {
          patches.push({ op: 'clear_field', fieldId });
        }
        break;
      }

      case 'table': {
        // Table fields are read-only in the web UI for now
        // Table editing would require a more complex UI (add/remove rows, cell editing)
        break;
      }

      default: {
        // Exhaustiveness check - TypeScript will error if a case is missing
        const _exhaustive: never = field;
        throw new Error(`Unhandled field kind: ${(_exhaustive as { kind: string }).kind}`);
      }
    }
  }

  return patches;
}

/**
 * Handle form save request.
 */
async function handleSave(
  req: IncomingMessage,
  res: ServerResponse,
  form: ParsedForm,
  filePath: string,
  ctx: CommandContext,
  updateForm: (form: ParsedForm) => void,
): Promise<void> {
  try {
    // Read request body
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks).toString('utf-8');

    // Parse form data
    const formData = parseFormBody(body);

    // Convert to patches
    const patches = formDataToPatches(formData, form);

    // Apply patches (mutates form in place)
    applyPatches(form, patches);

    // Update the in-memory form reference
    updateForm(form);

    // Generate versioned filename
    const newPath = generateVersionedPath(filePath);

    // Serialize the form
    const content = serializeForm(form, { includeMarkdownHeadings: true });

    if (ctx.dryRun) {
      logInfo(ctx, `[DRY RUN] Would save to: ${newPath}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, path: newPath, dryRun: true }));
      return;
    }

    // Write the file
    await writeFile(newPath, content);
    logInfo(ctx, pc.green(`Saved to: ${newPath}`));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, path: newPath }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: message }));
  }
}

/**
 * Render the form as HTML.
 * @public Exported for testing.
 */
export function renderFormHtml(form: ParsedForm, tabs?: Tab[] | null): string {
  const { schema, responsesByFieldId, docs } = form;
  const formTitle = schema.title ?? form.metadata?.title ?? schema.id;

  const groupsHtml = schema.groups
    .map((group) => renderGroup(group, responsesByFieldId, docs))
    .join('\n');
  const fieldCount = schema.groups.reduce((count, group) => count + group.children.length, 0);
  const pager = renderPagerHtml(fieldCount);

  // Build tab bar HTML if we have multiple tabs
  const showTabs = tabs && tabs.length > 1;
  const tabBarHtml = showTabs
    ? `<div class="tab-bar">
        ${tabs
          .map(
            (tab) =>
              `<button class="tab-btn${tab.id === 'form' ? ' active' : ''}" data-tab="${tab.id}">${escapeHtml(tab.label)}</button>`,
          )
          .join('\n        ')}
      </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(formTitle)} - Markform</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      line-height: 1.6;
      max-width: 800px;
      margin: 0 auto;
      padding: 2rem;
      background: #f8f9fa;
      color: #212529;
    }
    h1 { color: #495057; border-bottom: none; padding-bottom: 0.5rem; }
    /* Tab bar styles */
    .tab-bar {
      display: flex;
      gap: 0.25rem;
      margin-bottom: 1.5rem;
      border-bottom: 2px solid #dee2e6;
      padding-bottom: 0;
    }
    .save-toast {
      position: fixed;
      z-index: 100;
      right: 16px;
      bottom: 16px;
      max-width: min(440px, calc(100% - 32px));
      padding: 12px 16px;
      border-radius: 8px;
      background: #14532d;
      color: #fff;
      box-shadow: 0 4px 16px #0003;
      overflow-wrap: anywhere;
      pointer-events: none;
    }
    .save-toast[data-error="true"] {
      background: #991b1b;
    }
    .save-toast:empty {
      padding: 0;
    }
    .tab-btn {
      padding: 0.5rem 1rem;
      border: none;
      background: transparent;
      color: #6c757d;
      font-size: 0.95rem;
      cursor: pointer;
      border-bottom: 2px solid transparent;
      margin-bottom: -2px;
      transition: all 0.15s;
    }
    .tab-btn:hover {
      color: #495057;
    }
    .tab-btn.active {
      color: #0d6efd;
      border-bottom-color: #0d6efd;
      font-weight: 500;
    }
    .tab-content {
      display: none;
    }
    .tab-content.active {
      display: block;
    }
    /* Light theme syntax highlighting for tab content */
    .tab-content pre {
      background: #f8f9fa;
      color: #24292e;
      padding: 1rem;
      border-radius: 6px;
      border: 1px solid #e1e4e8;
      overflow-x: auto;
      font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
      font-size: 0.9rem;
      line-height: 1.5;
    }
    .syn-key { color: #005cc5; }
    .syn-string { color: #22863a; }
    .syn-number { color: #005cc5; }
    .syn-bool { color: #d73a49; }
    .syn-null { color: #d73a49; }
    .syn-comment { color: #6a737d; font-style: italic; }
    /* Jinja/MarkDoc syntax highlighting */
    .syn-jinja-tag { color: #6f42c1; font-weight: 500; }
    .syn-jinja-keyword { color: #d73a49; }
    .syn-jinja-attr { color: #005cc5; }
    .syn-jinja-value { color: #22863a; }
    /* Markdown syntax highlighting */
    .syn-md-header { color: #005cc5; font-weight: 600; }
    .syn-md-bold { font-weight: 600; }
    .syn-md-italic { font-style: italic; }
    .syn-md-code { background: #f1f3f5; padding: 0.1em 0.3em; border-radius: 3px; }
    .syn-md-link { color: #0366d6; }
    .syn-md-list { color: #d73a49; }
    /* View tab styles */
    .view-content { padding: 0.5rem 0; }
    .view-group { background: white; border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
    .view-group h2 { color: #6c757d; font-size: 1.25rem; margin-top: 0; }
    .view-field { margin-bottom: 1rem; padding-bottom: 0.75rem; border-bottom: 1px solid #e9ecef; }
    .view-field:last-child { border-bottom: none; margin-bottom: 0; padding-bottom: 0; }
    .view-field-label { font-weight: 600; color: #495057; margin-bottom: 0.25rem; }
    .view-field-value { color: #212529; }
    .view-field-empty { color: #adb5bd; font-style: italic; }
    /* Markdown content styles */
    .markdown-content { padding: 0.5rem 0; }
    .markdown-content h2 { font-size: 1.4rem; color: #24292e; margin: 1.5rem 0 0.75rem; }
    .markdown-content h3 { font-size: 1.2rem; color: #24292e; margin: 1.25rem 0 0.5rem; }
    .markdown-content h4 { font-size: 1.1rem; color: #24292e; margin: 1rem 0 0.5rem; }
    .markdown-content h5 { font-size: 1rem; color: #24292e; margin: 0.75rem 0 0.5rem; }
    .markdown-content p { margin: 0.75rem 0; line-height: 1.6; }
    .markdown-content li { margin: 0.25rem 0; margin-left: 1.5rem; line-height: 1.6; }
    .markdown-content li.checkbox-item { list-style: none; margin-left: 0; }
    .markdown-content code { background: #f1f3f5; padding: 0.2em 0.4em; border-radius: 3px; font-size: 0.9em; }
    .markdown-content pre { background: #f8f9fa; padding: 1rem; border-radius: 6px; border: 1px solid #e1e4e8; overflow-x: auto; }
    .markdown-content pre code { background: none; padding: 0; }
    .markdown-content a { color: #0366d6; text-decoration: none; }
    .markdown-content a:hover { text-decoration: underline; }
    .markdown-content strong { font-weight: 600; }
    /* Doc blocks (descriptions, instructions) and Markdown images */
    .doc-block { color: #495057; margin: 0 0 0.75rem; }
    .doc-block .markdown-content { padding: 0; }
    .doc-block .markdown-content > :first-child { margin-top: 0; }
    .doc-block .markdown-content > :last-child { margin-bottom: 0; }
    .doc-instructions { color: #6c757d; font-size: 0.9rem; }
    .md-image {
      max-width: 100%;
      height: auto;
      vertical-align: middle;
      border: 1px solid #e1e4e8;
      border-radius: 6px;
      background: white;
    }
    /* URL link with hover copy */
    .url-link {
      color: #0366d6;
      text-decoration: none;
      position: relative;
    }
    .url-link:hover {
      text-decoration: underline;
    }
    .url-copy-tooltip {
      position: fixed;
      padding: 0.25rem 0.5rem;
      background: #6c757d;
      color: white;
      border-radius: 4px;
      font-size: 0.75rem;
      white-space: nowrap;
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition: opacity 0.2s ease, visibility 0.2s ease, background 0.2s ease, transform 0.15s ease;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 0.25rem;
      z-index: 10000;
      box-shadow: 0 2px 8px rgba(0,0,0,0.15);
    }
    .url-copy-tooltip.visible {
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
    }
    .url-copy-tooltip:hover {
      background: #343a40;
      transform: translateY(-50%) scale(1.02);
    }
    .url-copy-tooltip svg {
      width: 12px;
      height: 12px;
      transition: opacity 0.15s ease;
    }
    .url-copy-tooltip.copied {
      background: #28a745;
    }
    .url-copy-tooltip.copied:hover {
      background: #218838;
    }
    .url-copy-tooltip.transitioning {
      opacity: 0.7;
    }
    /* Checkbox and state styles */
    .checkbox { font-size: 1.1em; margin-right: 0.25em; }
    .checkbox.checked { color: #28a745; }
    .checkbox.unchecked { color: #6c757d; }
    .state-badge { display: inline-block; width: 1.1em; text-align: center; margin-right: 0.25em; font-weight: 600; }
    .state-badge.state-active { color: #0d6efd; }
    .state-badge.state-incomplete { color: #ffc107; }
    .state-badge.state-na { color: #6c757d; }
    .state-badge.state-unfilled { color: #adb5bd; }
    .checkbox-list { list-style: none; padding-left: 0; margin: 0.25rem 0; }
    .checkbox-list .checkbox-item { margin-left: 0; }
    .loading { text-align: center; padding: 2rem; color: #6c757d; }
    .error { text-align: center; padding: 2rem; color: #dc3545; }
    h2 { color: #6c757d; font-size: 1.25rem; }
    .group {
      background: white;
      border-radius: 8px;
      padding: 1.5rem;
      margin-bottom: 1.5rem;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
    }
    .field {
      margin-bottom: 1.5rem;
      padding-bottom: 1rem;
      border-bottom: 1px solid #e9ecef;
    }
    .field:last-child { border-bottom: none; margin-bottom: 0; padding-bottom: 0; }
    .field-label {
      font-weight: 600;
      color: #495057;
      display: block;
      margin-bottom: 0.5rem;
    }
    .required { color: #dc3545; }
    .type-badge {
      font-size: 0.7rem;
      padding: 0.1rem 0.3rem;
      background: #e9ecef;
      border-radius: 3px;
      color: #6c757d;
      margin-left: 0.5rem;
      font-weight: normal;
    }
    input[type="text"],
    input[type="number"],
    input[type="url"],
    input[type="date"],
    textarea,
    select {
      width: 100%;
      padding: 0.5rem 0.75rem;
      font-size: 1rem;
      border: 1px solid #ced4da;
      border-radius: 4px;
      background: #fff;
      transition: border-color 0.15s ease-in-out;
    }
    input[type="url"] {
      font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
      font-size: 0.9rem;
    }
    input[type="text"]:focus,
    input[type="number"]:focus,
    input[type="url"]:focus,
    input[type="date"]:focus,
    textarea:focus,
    select:focus {
      outline: none;
      border-color: #80bdff;
      box-shadow: 0 0 0 0.2rem rgba(0,123,255,.25);
    }
    textarea {
      min-height: 100px;
      resize: vertical;
    }
    .checkbox-group {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .checkbox-item {
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }
    .checkbox-item input[type="checkbox"] {
      width: auto;
      margin: 0;
    }
    .checkbox-item label {
      margin: 0;
      font-weight: normal;
      cursor: pointer;
    }
    .checkbox-item select {
      width: auto;
      min-width: 120px;
    }
    .option-row {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      margin-bottom: 0.5rem;
    }
    .option-row:last-child { margin-bottom: 0; }
    .option-label {
      flex: 1;
    }
    .toolbar {
      position: fixed;
      bottom: 2rem;
      right: 2rem;
      display: flex;
      gap: 0.5rem;
    }
    .btn {
      padding: 0.75rem 1.5rem;
      border: none;
      border-radius: 6px;
      font-size: 1rem;
      cursor: pointer;
      transition: all 0.2s;
    }
    .btn-primary {
      background: #0d6efd;
      color: white;
    }
    .btn-primary:hover { background: #0b5ed7; }
    .field-help {
      font-size: 0.85rem;
      color: #6c757d;
      margin-top: 0.25rem;
    }
    .field-actions {
      display: flex;
      gap: 0.5rem;
      margin-top: 0.5rem;
    }
    .btn-skip {
      padding: 0.25rem 0.75rem;
      font-size: 0.85rem;
      background: #f8f9fa;
      border: 1px solid #ced4da;
      border-radius: 4px;
      color: #6c757d;
      cursor: pointer;
    }
    .btn-skip:hover {
      background: #e9ecef;
      color: #495057;
    }
    .field-skipped {
      opacity: 0.6;
    }
    /* Answers restored from this browser after a reload */
    .draft-notice {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem 1rem;
      margin: 0 0 1.5rem;
      padding: 0.75rem 1rem;
      background: #fff8e1;
      border: 1px solid #f0d58a;
      border-radius: 6px;
      color: #5c4400;
    }
    .draft-notice[hidden] { display: none; }
    .draft-notice p { margin: 0; flex: 1 1 16rem; }
    /* Pager for long forms */
    .pg-hidden { display: none !important; }
    .pager-status { color: #6c757d; font-size: 0.9rem; margin: 0 0 1rem; }
    .pager-status:focus { outline: none; }
    .pager-nav {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      margin: 1.5rem 0 6rem;
    }
    .pager-status[hidden], .pager-nav[hidden], .pager-nav [hidden] { display: none; }
    .pager-pages { display: flex; flex: 1; flex-wrap: wrap; justify-content: center; gap: 0.25rem; }
    .pager-page {
      min-width: 2.25rem;
      padding: 0.35rem 0.5rem;
      border: 1px solid #ced4da;
      border-radius: 4px;
      background: white;
      color: #495057;
      cursor: pointer;
    }
    .pager-page[aria-current="page"] { background: #0d6efd; border-color: #0d6efd; color: white; }
    .pager-page:disabled { opacity: 0.45; cursor: not-allowed; }
    .pager-message { flex-basis: 100%; margin: 0; color: #dc3545; font-weight: 600; }
    .pager-message:empty { display: none; }
    .btn-secondary { background: #e9ecef; color: #212529; }
    .btn-secondary:hover:not(:disabled) { background: #dee2e6; }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .field-missing { border-left: 3px solid #dc3545; padding-left: 0.75rem; }
    .group-continued > h2::after { content: ' (continued)'; font-weight: normal; }
    .group-continued > .doc-block { display: none; }
    .field-skipped input,
    .field-skipped textarea,
    .field-skipped select {
      background: #f8f9fa;
    }
    .field:not(.field-skipped) .skipped-badge { display: none; }
    .skipped-badge {
      font-size: 0.75rem;
      padding: 0.15rem 0.4rem;
      background: #6c757d;
      color: white;
      border-radius: 3px;
      margin-left: 0.5rem;
    }
    .skip-reason {
      font-size: 0.85rem;
      color: #6c757d;
      font-style: italic;
      margin-top: 0.25rem;
    }
    .table-container {
      overflow-x: auto;
    }
    .data-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9rem;
    }
    .data-table th,
    .data-table td {
      padding: 0.5rem 0.75rem;
      text-align: left;
      border: 1px solid #dee2e6;
    }
    .data-table th {
      background: #f8f9fa;
      font-weight: 600;
      color: #495057;
    }
    .data-table tbody tr:hover {
      background: #f8f9fa;
    }
    /* Print styles */
    @media print {
      body {
        background: white;
        padding: 0;
        margin: 0;
      }
      h1 {
        margin-top: 0;
        padding-top: 0;
      }
      .tab-bar {
        display: none !important;
      }
      .tab-content {
        display: none !important;
      }
      .tab-content.active {
        display: block !important;
      }
      .pg-hidden { display: block !important; }
      .pager-status, .pager-nav { display: none !important; }
      .group-continued > h2::after { content: none; }
      .group-continued > .doc-block { display: block; }
      .group {
        box-shadow: none;
        border: 1px solid #dee2e6;
        break-inside: avoid;
        page-break-inside: avoid;
      }
      .url-link {
        color: #0d6efd;
        text-decoration: none;
      }
      .url-copy-tooltip {
        display: none !important;
      }
      a[href]:after {
        content: none;
      }
    }
  </style>
</head>
<body>
  <h1>${escapeHtml(formTitle)}</h1>
  ${tabBarHtml}
  <div id="tab-view" class="tab-content">
    <div class="loading">Loading...</div>
  </div>
  <div id="tab-form" class="tab-content active">
    <form method="POST" action="/save" id="markform" data-form-id="${escapeHtml(schema.id)}">
      <div class="draft-notice" id="draft-notice" hidden>
        <p id="draft-notice-text"></p>
        <button type="button" class="btn btn-secondary" id="draft-discard">Discard restored answers</button>
      </div>
      ${pager.status}
      ${renderDocBlocksHtml(docs, schema.id)}
      ${groupsHtml}
      ${pager.nav}
      <div class="toolbar">
        <button type="submit" class="btn btn-primary">Save</button>
      </div>
    </form>
  </div>
  ${showTabs ? '<div id="tab-other" class="tab-content"><div class="loading">Loading...</div></div>' : ''}
  <div id="save-toast" class="save-toast" role="status" aria-atomic="true"></div>
  <script>
    // Copy YAML content handler for Fill Record tab (must be global for dynamically loaded content)
    function frCopyYaml(btn) {
      const pre = btn.parentElement.querySelector('pre');
      navigator.clipboard.writeText(pre.textContent).then(() => {
        const orig = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => btn.textContent = orig, 1500);
      });
    }

    // Tooltip handlers for Fill Record visualizations (must be global for dynamically loaded content)
    function frShowTip(el) {
      var tip = document.getElementById('fr-tooltip');
      if (tip && el.dataset.tooltip) {
        tip.textContent = el.dataset.tooltip;
        // Position tooltip centered above the element
        var rect = el.getBoundingClientRect();
        tip.style.left = (rect.left + rect.width / 2) + 'px';
        tip.style.top = (rect.top - 8) + 'px';
        tip.style.transform = 'translate(-50%, -100%)';
        tip.classList.add('visible');
      }
    }
    function frHideTip() {
      var tip = document.getElementById('fr-tooltip');
      if (tip) tip.classList.remove('visible');
    }

    // Track fields marked for skip, starting with those saved as skipped
    const skippedFields = new Set(
      Array.from(document.querySelectorAll('.btn-skip.btn-skip-active')).map(btn => btn.dataset.skipField)
    );

    // Handle skip button clicks
    document.querySelectorAll('.btn-skip').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const fieldId = e.target.dataset.skipField;
        if (!fieldId) return;

        // Toggle skip state
        if (skippedFields.has(fieldId)) {
          skippedFields.delete(fieldId);
          e.target.textContent = 'Skip';
          e.target.classList.remove('btn-skip-active');
          // Re-enable the field input
          const fieldDiv = e.target.closest('.field');
          fieldDiv.classList.remove('field-skipped');
          fieldDiv.querySelectorAll('input, select, textarea').forEach(input => {
            input.disabled = false;
          });
        } else {
          skippedFields.add(fieldId);
          e.target.textContent = 'Unskip';
          e.target.classList.add('btn-skip-active');
          // Disable the field input to show it's skipped
          const fieldDiv = e.target.closest('.field');
          fieldDiv.classList.add('field-skipped');
          fieldDiv.querySelectorAll('input, select, textarea').forEach(input => {
            input.disabled = true;
          });
        }
      });
    });

    const saveToast = document.getElementById('save-toast');
    let toastTimer;
    function showSaveToast(message, isError = false) {
      clearTimeout(toastTimer);
      saveToast.dataset.error = String(isError);
      saveToast.textContent = message;
      if (!isError) {
        toastTimer = setTimeout(() => { saveToast.textContent = ''; }, 8000);
      }
    }

    const editor = document.getElementById('markform');
    const saveButton = editor.querySelector('button[type="submit"]');

    // Keep unsaved answers in this browser, so a reload, a closed tab or a
    // stopped form server does not lose them. Save clears the copy.
    const draft = (function initDraft() {
      const key = 'markform-draft:' + editor.dataset.formId;
      const controls = Array.from(editor.elements).filter(el => el.name);
      const isToggle = (el) => el.type === 'checkbox' || el.type === 'radio';
      const signature = controls.map(el => el.name + ':' + el.type).join('|');
      const notice = document.getElementById('draft-notice');
      let storage = null;
      try {
        storage = window.localStorage;
        storage.getItem(key);
      } catch {
        storage = null;
      }

      function snapshot() {
        return JSON.stringify({
          values: controls.map(el => (isToggle(el) ? el.checked : el.value)),
          skipped: Array.from(skippedFields).sort(),
        });
      }

      function apply(state) {
        controls.forEach((el, i) => {
          const value = state.values[i];
          if (isToggle(el)) el.checked = value === true;
          else if (typeof value === 'string') el.value = value;
        });
        const skipped = new Set(state.skipped || []);
        editor.querySelectorAll('.btn-skip[data-skip-field]').forEach(btn => {
          const fieldId = btn.dataset.skipField;
          if (skipped.has(fieldId) !== skippedFields.has(fieldId)) btn.click();
        });
      }

      // What the server holds: the page as served, then whatever Save sent
      let baseline = snapshot();

      function sync() {
        if (!storage) return;
        const current = snapshot();
        try {
          if (current === baseline) storage.removeItem(key);
          else storage.setItem(key, JSON.stringify({ v: 1, signature, changedAt: Date.now(), state: current }));
        } catch {
          // Storage full or blocked: the open tab still holds the answers
        }
      }

      function restore() {
        if (!storage) return;
        let record = null;
        let state = null;
        try {
          record = JSON.parse(storage.getItem(key) || 'null');
          state = record && record.v === 1 && record.signature === signature ? JSON.parse(record.state) : null;
        } catch {
          state = null;
        }
        if (!state || !Array.isArray(state.values) || state.values.length !== controls.length) return;
        if (record.state === baseline) return;
        apply(state);
        const when = new Date(record.changedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
        document.getElementById('draft-notice-text').textContent =
          'Restored answers you had not saved yet (last changed ' + when + '). Click Save to keep them.';
        notice.hidden = false;
      }

      // Restore before listening, so restoring does not count as a new change
      restore();

      document.getElementById('draft-discard').addEventListener('click', () => {
        apply(JSON.parse(baseline));
        notice.hidden = true;
        editor.dispatchEvent(new Event('change')); // Refreshes the pager and the stored copy
      });
      editor.addEventListener('input', sync);
      editor.addEventListener('change', sync);
      editor.addEventListener('click', (e) => {
        if (e.target.closest('.btn-skip')) sync();
      });

      return {
        snapshot,
        markSaved(state) {
          baseline = state;
          notice.hidden = true;
          sync();
        },
        keptMessage() {
          return storage
            ? 'Your answers are kept in this browser, even if you reload. Click Save again once the form server is back.'
            : 'Keep this tab open, then click Save again once the form server is back.';
        },
      };
    })();

    editor.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (saveButton.disabled) return;
      const sentState = draft.snapshot();
      const formData = new FormData(editor);
      const params = new URLSearchParams();

      // Add skip markers for skipped fields
      for (const fieldId of skippedFields) {
        params.append('__skip__' + fieldId, '1');
      }

      for (const [key, value] of formData) {
        params.append(key, value);
      }
      saveButton.disabled = true;
      try {
        const res = await fetch('/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString()
        });
        // A proxy in front of a stopped server answers with an HTML error page
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        if (res.ok && data && data.success) {
          for (const key of Object.keys(tabCache)) delete tabCache[key];
          if (!data.dryRun) draft.markSaved(sentState);
          showSaveToast((data.dryRun ? 'Would save to: ' : 'Answers saved to: ') + data.path);
        } else if (data && data.error) {
          showSaveToast('Save failed: ' + data.error, true);
        } else {
          showSaveToast('Not saved: the form server did not respond (HTTP ' + res.status + '). ' + draft.keptMessage(), true);
        }
      } catch {
        showSaveToast('Not saved: the form server could not be reached. ' + draft.keptMessage(), true);
      } finally {
        saveButton.disabled = false;
      }
    });

    // Pager: show FORM_PAGE_SIZE questions at a time on long forms
    (function initPager() {
      const nav = document.getElementById('pager-nav');
      if (!nav) return;
      const status = document.getElementById('pager-status');
      const message = document.getElementById('pager-message');
      const prevButton = document.getElementById('pager-prev');
      const nextButton = document.getElementById('pager-next');
      const pageButtons = Array.from(nav.querySelectorAll('.pager-page'));
      const pageSize = Number(nav.dataset.pageSize);
      const fields = Array.from(editor.querySelectorAll('.field[data-field-id]'));
      const groups = Array.from(editor.querySelectorAll('.group'));
      const formDocs = Array.from(editor.children).filter(el => el.classList.contains('doc-block'));
      const pageCount = pageButtons.length;
      fields.forEach((field, i) => { field.dataset.page = String(Math.floor(i / pageSize)); });
      const pageOf = (field) => Number(field.dataset.page);
      const controlsOf = (field) =>
        Array.from(field.querySelectorAll('input, select, textarea')).filter(c => !c.disabled);
      let current = 0;

      // Whether a field blocks Next: invalid input, or a required field left
      // unanswered under the same rules as the engine's validator.
      function isMissing(field) {
        if (field.classList.contains('field-skipped')) return false;
        const controls = controlsOf(field);
        if (controls.some(c => !c.checkValidity())) return true;
        if (field.dataset.required !== 'true') return false;
        const kind = field.dataset.kind;
        if (kind === 'table') return false; // Tables are read-only in the editor
        if (kind === 'multi_select') return !controls.some(c => c.checked);
        if (kind === 'checkboxes') {
          const mode = field.dataset.checkboxMode;
          if (mode === 'simple') return controls.some(c => !c.checked);
          const states = controls.map(c => c.value);
          if (mode === 'explicit') return states.includes('unfilled');
          return states.some(s => s === 'active' || s === 'incomplete') ||
            !states.some(s => s === 'done' || s === 'na');
        }
        return controls.some(c => c.value.trim() === '');
      }

      // Pages up to the first one with a missing answer can be opened.
      function lastOpenPage() {
        const missing = fields.find(isMissing);
        return missing ? pageOf(missing) : pageCount - 1;
      }

      function updatePageButtons() {
        const lastOpen = lastOpenPage();
        pageButtons.forEach((btn, page) => {
          btn.disabled = page > lastOpen;
          if (page === current) btn.setAttribute('aria-current', 'page');
          else btn.removeAttribute('aria-current');
        });
      }

      function showPage(page, options) {
        current = Math.max(0, Math.min(page, pageCount - 1));
        fields.forEach(field => {
          field.classList.toggle('pg-hidden', pageOf(field) !== current);
          field.classList.remove('field-missing');
        });
        groups.forEach(group => {
          const pages = Array.from(group.querySelectorAll('.field[data-page]')).map(pageOf);
          const visible = pages.length > 0 ? pages.includes(current) : current === 0;
          group.classList.toggle('pg-hidden', !visible);
          group.classList.toggle('group-continued', visible && Math.min(...pages) < current);
        });
        formDocs.forEach(doc => doc.classList.toggle('pg-hidden', current !== 0));
        const first = current * pageSize + 1;
        const last = Math.min(fields.length, first + pageSize - 1);
        status.textContent = 'Page ' + (current + 1) + ' of ' + pageCount +
          ' · Questions ' + first + '–' + last + ' of ' + fields.length;
        message.textContent = '';
        prevButton.disabled = current === 0;
        nextButton.hidden = current === pageCount - 1;
        updatePageButtons();
        if (options && options.userAction) {
          history.replaceState(null, '', '#page-' + (current + 1));
          status.scrollIntoView({ block: 'start' });
          status.focus({ preventScroll: true });
        }
      }

      nextButton.addEventListener('click', () => {
        const missing = fields.filter(field => pageOf(field) === current && isMissing(field));
        if (missing.length === 0) {
          showPage(current + 1, { userAction: true });
          return;
        }
        missing.forEach(field => field.classList.add('field-missing'));
        message.textContent = missing.length === 1
          ? 'Answer the highlighted question to continue.'
          : 'Answer the ' + missing.length + ' highlighted questions to continue.';
        const control = controlsOf(missing[0])[0];
        missing[0].scrollIntoView({ block: 'center' });
        if (control) {
          control.focus({ preventScroll: true });
          if (!control.checkValidity()) control.reportValidity();
        }
      });
      prevButton.addEventListener('click', () => showPage(current - 1, { userAction: true }));
      pageButtons.forEach((btn, page) => {
        btn.addEventListener('click', () => showPage(page, { userAction: true }));
      });

      // Clear highlights as questions get answered
      function refresh() {
        let remaining = 0;
        editor.querySelectorAll('.field-missing').forEach(field => {
          if (isMissing(field)) remaining++;
          else field.classList.remove('field-missing');
        });
        if (remaining === 0) message.textContent = '';
        updatePageButtons();
      }
      editor.addEventListener('input', refresh);
      editor.addEventListener('change', refresh);
      editor.addEventListener('click', (e) => {
        if (e.target.closest('.btn-skip')) refresh();
      });

      // Enter in a text box would submit the whole form; keep it on this page
      editor.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault();
      });

      // The browser can only point at an invalid answer it can see, so open
      // the page with the first invalid answer before Save validates the form
      saveButton.addEventListener('click', () => {
        const invalid = fields.find(field => controlsOf(field).some(c => !c.checkValidity()));
        if (invalid && pageOf(invalid) !== current) showPage(pageOf(invalid), { userAction: true });
      });

      function pageFromHash() {
        const match = /^#page-([0-9]+)$/.exec(location.hash);
        return match ? Number(match[1]) - 1 : null;
      }
      window.addEventListener('hashchange', () => {
        const page = pageFromHash();
        if (page !== null) showPage(Math.min(page, lastOpenPage()));
      });

      status.hidden = false;
      nav.hidden = false;
      showPage(Math.min(pageFromHash() ?? 0, lastOpenPage()));
    })();

    // Tab switching logic
    const tabButtons = document.querySelectorAll('.tab-btn');
    const tabViewContent = document.getElementById('tab-view');
    const tabFormContent = document.getElementById('tab-form');
    const tabOtherContent = document.getElementById('tab-other');
    const tabCache = {};

    // Function to show a specific tab
    async function showTab(tabId) {
      // Hide all tab content
      if (tabViewContent) tabViewContent.classList.remove('active');
      if (tabFormContent) tabFormContent.classList.remove('active');
      if (tabOtherContent) tabOtherContent.classList.remove('active');

      if (tabId === 'form') {
        // Show Edit (form) tab - pre-rendered content
        if (tabFormContent) tabFormContent.classList.add('active');
      } else if (tabId === 'view') {
        // Show View tab
        if (tabViewContent) {
          tabViewContent.classList.add('active');
          // Fetch content if not cached
          if (!tabCache[tabId]) {
            tabViewContent.innerHTML = '<div class="loading">Loading...</div>';
            try {
              const response = await fetch('/tab/' + tabId);
              if (response.ok) {
                tabCache[tabId] = await response.text();
              } else {
                tabCache[tabId] = '<div class="error">No content available for this tab.</div>';
              }
            } catch (err) {
              tabCache[tabId] = '<div class="error">No content available for this tab.</div>';
            }
          }
          tabViewContent.innerHTML = tabCache[tabId];
        }
      } else {
        // Show other tab content (source, report, values, schema)
        if (tabOtherContent) {
          tabOtherContent.classList.add('active');
          // Fetch content if not cached
          if (!tabCache[tabId]) {
            tabOtherContent.innerHTML = '<div class="loading">Loading...</div>';
            try {
              const response = await fetch('/tab/' + tabId);
              if (response.ok) {
                tabCache[tabId] = await response.text();
              } else {
                tabCache[tabId] = '<div class="error">No content available for this tab.</div>';
              }
            } catch (err) {
              tabCache[tabId] = '<div class="error">No content available for this tab.</div>';
            }
          }
          tabOtherContent.innerHTML = tabCache[tabId];
        }
      }
    }

    // Navigate to a tab by id, updating the button state and hash
    let navigating = false;
    async function navigateToTab(tabId, updateHash = true) {
      navigating = true;
      tabButtons.forEach(b => b.classList.remove('active'));
      const btn = document.querySelector('[data-tab="' + tabId + '"]');
      if (btn) btn.classList.add('active');
      if (updateHash) location.hash = tabId;
      await showTab(tabId);
      navigating = false;
    }

    tabButtons.forEach(btn => {
      btn.addEventListener('click', async () => {
        await navigateToTab(btn.dataset.tab);
      });
    });

    // Handle hash-based navigation (back/forward, direct URL)
    window.addEventListener('hashchange', () => {
      if (navigating) return;
      const hash = window.location.hash.slice(1);
      const tabId = Array.from(tabButtons).some(btn => btn.dataset.tab === hash) ? hash : 'form';
      navigateToTab(tabId, false);
    });

    // Edit is already visible. Honor explicit tab links.
    const initialTab = window.location.hash.slice(1);
    if (Array.from(tabButtons).some(btn => btn.dataset.tab === initialTab)) {
      navigateToTab(initialTab, false);
    }

    // URL copy tooltip functionality - initialize once
    (function initUrlCopyTooltip() {
      // Feather copy icon SVG (inline to avoid external dependency)
      const copyIconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';

      // Shared state
      let activeLink = null;
      let hideTimeout = null;

      // Create tooltip element
      const tooltip = document.createElement('span');
      tooltip.id = 'url-copy-tooltip';
      tooltip.className = 'url-copy-tooltip';
      tooltip.innerHTML = copyIconSvg + ' Copy';
      document.body.appendChild(tooltip);

      function showTooltip(link) {
        if (hideTimeout) {
          clearTimeout(hideTimeout);
          hideTimeout = null;
        }
        activeLink = link;
        const rect = link.getBoundingClientRect();
        tooltip.style.left = (rect.right + 6) + 'px';
        tooltip.style.top = (rect.top + rect.height / 2) + 'px';
        tooltip.style.transform = 'translateY(-50%)';
        tooltip.classList.add('visible');
      }

      function hideTooltip() {
        hideTimeout = setTimeout(() => {
          tooltip.classList.remove('visible');
          activeLink = null;
        }, 100);
      }

      // Tooltip hover keeps it visible
      tooltip.addEventListener('mouseenter', () => {
        if (hideTimeout) {
          clearTimeout(hideTimeout);
          hideTimeout = null;
        }
      });

      tooltip.addEventListener('mouseleave', () => {
        hideTooltip();
      });

      // Handle click on tooltip
      tooltip.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!activeLink) return;
        const url = activeLink.getAttribute('data-url') || activeLink.getAttribute('href');
        if (!url) return;
        try {
          await navigator.clipboard.writeText(url);
          // Transition to copied state
          tooltip.classList.add('transitioning');
          setTimeout(() => {
            tooltip.innerHTML = 'Copied!';
            tooltip.classList.add('copied');
            tooltip.classList.remove('transitioning');
          }, 100);
          // Reset after delay
          setTimeout(() => {
            tooltip.classList.add('transitioning');
            setTimeout(() => {
              tooltip.innerHTML = copyIconSvg + ' Copy';
              tooltip.classList.remove('copied');
              tooltip.classList.remove('transitioning');
            }, 100);
          }, 1500);
        } catch (err) {
          tooltip.innerHTML = 'Failed';
          setTimeout(() => {
            tooltip.innerHTML = copyIconSvg + ' Copy';
          }, 1500);
        }
      });

      // Function to attach hover listeners to new links
      function attachLinkListeners() {
        document.querySelectorAll('.url-link').forEach(link => {
          if (link.hasAttribute('data-tooltip-setup')) return;
          link.setAttribute('data-tooltip-setup', 'true');
          link.addEventListener('mouseenter', () => showTooltip(link));
          link.addEventListener('mouseleave', () => hideTooltip());
        });
      }

      // Attach to links after tab content loads
      const originalShowTab = showTab;
      showTab = async function(tabId) {
        await originalShowTab(tabId);
        attachLinkListeners();
      };

      // Initial setup
      setTimeout(attachLinkListeners, 100);
    })();
  </script>
</body>
</html>`;
}

/**
 * Render a field group as HTML.
 */
function renderGroup(
  group: FieldGroup,
  responses: ParsedForm['responsesByFieldId'],
  docs: readonly DocumentationBlock[],
): string {
  const groupTitle = group.title ?? group.id;
  const fieldsHtml = group.children
    .map((field) => {
      const response = responses[field.id];
      const value = response?.state === 'answered' ? response.value : undefined;
      const isSkipped = response?.state === 'skipped';
      const skipReason = isSkipped ? response?.reason : undefined;
      return renderFieldHtml(field, value, isSkipped, skipReason, docs);
    })
    .join('\n');

  return `
  <div class="group">
    <h2>${escapeHtml(groupTitle)}</h2>
    ${renderDocBlocksHtml(docs, group.id)}
    ${fieldsHtml}
  </div>`;
}

/**
 * Render the pager for forms with more than FORM_PAGE_SIZE questions.
 *
 * Both parts start hidden; the page script reveals them and hides the questions
 * on other pages, so without JavaScript the whole form stays visible.
 * @public Exported for testing.
 */
export function renderPagerHtml(fieldCount: number): { status: string; nav: string } {
  const pageCount = Math.ceil(fieldCount / FORM_PAGE_SIZE);
  if (pageCount <= 1) {
    return { status: '', nav: '' };
  }
  const pageButtons = Array.from(
    { length: pageCount },
    (_, page) =>
      `<button type="button" class="pager-page" data-page="${page}" aria-label="Page ${page + 1}">${page + 1}</button>`,
  ).join('');
  return {
    status:
      '<p class="pager-status" id="pager-status" tabindex="-1" aria-live="polite" hidden></p>',
    nav: `<nav class="pager-nav" id="pager-nav" aria-label="Question pages" data-page-size="${FORM_PAGE_SIZE}" hidden>
        <p class="pager-message" id="pager-message" role="alert"></p>
        <button type="button" class="btn btn-secondary" id="pager-prev">Previous</button>
        <div class="pager-pages">${pageButtons}</div>
        <button type="button" class="btn btn-primary" id="pager-next">Next</button>
      </nav>`,
  };
}

/**
 * Render a field as HTML, with its doc blocks (description, images) under the label.
 * @public Exported for testing.
 */
export function renderFieldHtml(
  field: Field,
  value: FieldValue | undefined,
  isSkipped?: boolean,
  skipReason?: string,
  docs: readonly DocumentationBlock[] = [],
): string {
  const skipped = isSkipped === true;
  const requiredMark = field.required ? '<span class="required">*</span>' : '';
  const typeLabel = `<span class="type-badge">${field.kind}</span>`;
  const skippedBadge = skipped ? `<span class="skipped-badge">Skipped</span>` : '';
  const skipReasonHtml =
    skipped && skipReason
      ? `<div class="skip-reason">(skipped: ${escapeHtml(skipReason)})</div>`
      : '';
  const fieldClass = skipped ? 'field field-skipped' : 'field';
  // The pager script reads these to apply the engine's required-field rules.
  const checkboxMode = field.kind === 'checkboxes' ? (field.checkboxMode ?? 'multi') : null;
  const dataAttrs =
    ` data-field-id="${escapeHtml(field.id)}" data-kind="${field.kind}"` +
    (field.required ? ' data-required="true"' : '') +
    (checkboxMode ? ` data-checkbox-mode="${checkboxMode}"` : '');
  const disabledAttr = skipped ? ' disabled' : '';

  let inputHtml: string;

  switch (field.kind) {
    case 'string':
      inputHtml = renderStringInput(field, value, disabledAttr);
      break;
    case 'number':
      inputHtml = renderNumberInput(field, value, disabledAttr);
      break;
    case 'string_list':
      inputHtml = renderStringListInput(field, value, disabledAttr);
      break;
    case 'single_select':
      inputHtml = renderSingleSelectInput(
        field,
        value as SingleSelectValue | undefined,
        disabledAttr,
      );
      break;
    case 'multi_select':
      inputHtml = renderMultiSelectInput(
        field,
        value as MultiSelectValue | undefined,
        disabledAttr,
      );
      break;
    case 'checkboxes':
      inputHtml = renderCheckboxesInput(field, value as CheckboxesValue | undefined, disabledAttr);
      break;
    case 'url':
      inputHtml = renderUrlInput(field, value, disabledAttr);
      break;
    case 'url_list':
      inputHtml = renderUrlListInput(field, value, disabledAttr);
      break;
    case 'date':
      inputHtml = renderDateInput(field, value, disabledAttr);
      break;
    case 'year':
      inputHtml = renderYearInput(field, value, disabledAttr);
      break;
    case 'table':
      inputHtml = renderTableInput(field, value as TableValue | undefined, disabledAttr);
      break;
    default: {
      // Exhaustiveness check - TypeScript will error if a case is missing
      const _exhaustive: never = field;
      throw new Error(`Unhandled field kind: ${(_exhaustive as { kind: string }).kind}`);
    }
  }

  // Add skip button for optional, non-skipped fields
  // A field saved as skipped keeps its button as Unskip, so the next Save sends
  // the skip again instead of clearing it
  const skipButton = !field.required
    ? `<div class="field-actions">
        <button type="button" class="btn-skip${skipped ? ' btn-skip-active' : ''}" data-skip-field="${field.id}">${skipped ? 'Unskip' : 'Skip'}</button>
      </div>`
    : '';

  return `
    <div class="${fieldClass}"${dataAttrs}>
      <label class="field-label" for="field-${field.id}">
        ${escapeHtml(field.label)} ${requiredMark} ${typeLabel} ${skippedBadge}
      </label>
      ${renderDocBlocksHtml(docs, field.id)}
      ${inputHtml}
      ${skipReasonHtml}
      ${skipButton}
    </div>`;
}

/**
 * Render a string field as text input.
 */
function renderStringInput(
  field: StringField,
  value: FieldValue | undefined,
  disabledAttr: string,
): string {
  const currentValue = value?.kind === 'string' && value.value !== null ? value.value : '';
  const requiredAttr = field.required ? ' required' : '';
  const minLengthAttr = field.minLength !== undefined ? ` minlength="${field.minLength}"` : '';
  const maxLengthAttr = field.maxLength !== undefined ? ` maxlength="${field.maxLength}"` : '';
  const placeholderAttr = field.placeholder
    ? ` placeholder="${escapeHtml(field.placeholder)}"`
    : '';

  return `<input type="text" id="field-${field.id}" name="${field.id}" value="${escapeHtml(currentValue)}"${requiredAttr}${minLengthAttr}${maxLengthAttr}${placeholderAttr}${disabledAttr}>`;
}

/**
 * Render a number field as number input.
 */
function renderNumberInput(
  field: NumberField,
  value: FieldValue | undefined,
  disabledAttr: string,
): string {
  const currentValue = value?.kind === 'number' && value.value !== null ? String(value.value) : '';
  const requiredAttr = field.required ? ' required' : '';
  const minAttr = field.min !== undefined ? ` min="${field.min}"` : '';
  const maxAttr = field.max !== undefined ? ` max="${field.max}"` : '';
  const stepAttr = field.integer ? ' step="1"' : '';
  const placeholderAttr = field.placeholder
    ? ` placeholder="${escapeHtml(field.placeholder)}"`
    : '';

  return `<input type="number" id="field-${field.id}" name="${field.id}" value="${escapeHtml(currentValue)}"${requiredAttr}${minAttr}${maxAttr}${stepAttr}${placeholderAttr}${disabledAttr}>`;
}

/**
 * Render a string list field as textarea.
 */
function renderStringListInput(
  field: StringListField,
  value: FieldValue | undefined,
  disabledAttr: string,
): string {
  const items = value?.kind === 'string_list' ? value.items : [];
  const currentValue = items.join('\n');
  const requiredAttr = field.required ? ' required' : '';
  // Use field placeholder or default
  const placeholderText = field.placeholder
    ? `${escapeHtml(field.placeholder)} (one item per line)`
    : 'Enter one item per line';

  return `<textarea id="field-${field.id}" name="${field.id}" placeholder="${placeholderText}"${requiredAttr}${disabledAttr}>${escapeHtml(currentValue)}</textarea>`;
}

/**
 * Render a URL field as url input.
 */
function renderUrlInput(
  field: UrlField,
  value: FieldValue | undefined,
  disabledAttr: string,
): string {
  const currentValue = value?.kind === 'url' && value.value !== null ? value.value : '';
  const requiredAttr = field.required ? ' required' : '';
  // Use field placeholder or default
  const placeholderText = field.placeholder ?? 'https://example.com';

  return `<input type="url" id="field-${field.id}" name="${field.id}" value="${escapeHtml(currentValue)}" placeholder="${escapeHtml(placeholderText)}"${requiredAttr}${disabledAttr}>`;
}

/**
 * Render a URL list field as textarea.
 */
function renderUrlListInput(
  field: UrlListField,
  value: FieldValue | undefined,
  disabledAttr: string,
): string {
  const items = value?.kind === 'url_list' ? value.items : [];
  const currentValue = items.join('\n');
  const requiredAttr = field.required ? ' required' : '';
  // Use field placeholder or default
  const placeholderText = field.placeholder
    ? `${escapeHtml(field.placeholder)} (one URL per line)`
    : 'Enter one URL per line';

  return `<textarea id="field-${field.id}" name="${field.id}" placeholder="${placeholderText}"${requiredAttr}${disabledAttr}>${escapeHtml(currentValue)}</textarea>`;
}

/**
 * Render a date field as date input.
 */
function renderDateInput(
  field: DateField,
  value: FieldValue | undefined,
  disabledAttr: string,
): string {
  const currentValue = value?.kind === 'date' && value.value !== null ? value.value : '';
  const requiredAttr = field.required ? ' required' : '';
  const minAttr = field.min !== undefined ? ` min="${field.min}"` : '';
  const maxAttr = field.max !== undefined ? ` max="${field.max}"` : '';

  return `<input type="date" id="field-${field.id}" name="${field.id}" value="${escapeHtml(currentValue)}"${requiredAttr}${minAttr}${maxAttr}${disabledAttr}>`;
}

/**
 * Render a year field as number input.
 */
function renderYearInput(
  field: YearField,
  value: FieldValue | undefined,
  disabledAttr: string,
): string {
  const currentValue = value?.kind === 'year' && value.value !== null ? String(value.value) : '';
  const requiredAttr = field.required ? ' required' : '';
  const minAttr = field.min !== undefined ? ` min="${field.min}"` : ' min="1000"';
  const maxAttr = field.max !== undefined ? ` max="${field.max}"` : ' max="2500"';

  return `<input type="number" id="field-${field.id}" name="${field.id}" value="${escapeHtml(currentValue)}" step="1" placeholder="YYYY"${requiredAttr}${minAttr}${maxAttr}${disabledAttr}>`;
}

/**
 * Render a single-select field as select element.
 */
function renderSingleSelectInput(
  field: SingleSelectField,
  value: SingleSelectValue | undefined,
  disabledAttr: string,
): string {
  const selected = value?.selected ?? null;
  const requiredAttr = field.required ? ' required' : '';

  const options = field.options
    .map((opt) => {
      const isSelected = selected === opt.id;
      const selectedAttr = isSelected ? ' selected' : '';
      return `<option value="${escapeHtml(opt.id)}"${selectedAttr}>${escapeHtml(opt.label)}</option>`;
    })
    .join('\n      ');

  return `<select id="field-${field.id}" name="${field.id}"${requiredAttr}${disabledAttr}>
      <option value="">-- Select --</option>
      ${options}
    </select>`;
}

/**
 * Render a multi-select field as checkboxes.
 */
function renderMultiSelectInput(
  field: MultiSelectField,
  value: MultiSelectValue | undefined,
  disabledAttr: string,
): string {
  const selected = value?.selected ?? [];

  const checkboxes = field.options
    .map((opt) => {
      const isChecked = selected.includes(opt.id);
      const checkedAttr = isChecked ? ' checked' : '';
      const checkboxId = `field-${field.id}-${opt.id}`;
      return `<div class="checkbox-item">
        <input type="checkbox" id="${checkboxId}" name="${field.id}" value="${escapeHtml(opt.id)}"${checkedAttr}${disabledAttr}>
        <label for="${checkboxId}">${escapeHtml(opt.label)}</label>
      </div>`;
    })
    .join('\n      ');

  return `<div class="checkbox-group">
      ${checkboxes}
    </div>`;
}

/**
 * Render checkboxes field based on mode.
 */
function renderCheckboxesInput(
  field: CheckboxesField,
  value: CheckboxesValue | undefined,
  disabledAttr: string,
): string {
  const checkboxValues = value?.values ?? {};
  const mode = field.checkboxMode ?? 'multi';

  if (mode === 'simple') {
    // Simple mode: render as HTML checkboxes
    const checkboxes = field.options
      .map((opt) => {
        const state = checkboxValues[opt.id];
        const isChecked = state === 'done';
        const checkedAttr = isChecked ? ' checked' : '';
        const checkboxId = `field-${field.id}-${opt.id}`;
        return `<div class="checkbox-item">
        <input type="checkbox" id="${checkboxId}" name="${field.id}" value="${escapeHtml(opt.id)}"${checkedAttr}${disabledAttr}>
        <label for="${checkboxId}">${escapeHtml(opt.label)}</label>
      </div>`;
      })
      .join('\n      ');

    return `<div class="checkbox-group">
      ${checkboxes}
    </div>`;
  }

  if (mode === 'explicit') {
    // Explicit mode: render as select with yes/no/unfilled options
    const rows = field.options
      .map((opt) => {
        const state = checkboxValues[opt.id] ?? 'unfilled';
        const selectId = `field-${field.id}-${opt.id}`;
        const selectName = `${field.id}.${opt.id}`;

        return `<div class="option-row">
        <span class="option-label">${escapeHtml(opt.label)}</span>
        <select id="${selectId}" name="${selectName}"${disabledAttr}>
          <option value="unfilled"${state === 'unfilled' ? ' selected' : ''}>-- Select --</option>
          <option value="yes"${state === 'yes' ? ' selected' : ''}>Yes</option>
          <option value="no"${state === 'no' ? ' selected' : ''}>No</option>
        </select>
      </div>`;
      })
      .join('\n      ');

    return `<div class="checkbox-group">
      ${rows}
    </div>`;
  }

  // Multi mode: render as select with multiple state options
  const rows = field.options
    .map((opt) => {
      const state = checkboxValues[opt.id] ?? 'todo';
      const selectId = `field-${field.id}-${opt.id}`;
      const selectName = `${field.id}.${opt.id}`;

      return `<div class="option-row">
        <span class="option-label">${escapeHtml(opt.label)}</span>
        <select id="${selectId}" name="${selectName}"${disabledAttr}>
          <option value="todo"${state === 'todo' ? ' selected' : ''}>To Do</option>
          <option value="active"${state === 'active' ? ' selected' : ''}>Active</option>
          <option value="done"${state === 'done' ? ' selected' : ''}>Done</option>
          <option value="incomplete"${state === 'incomplete' ? ' selected' : ''}>Incomplete</option>
          <option value="na"${state === 'na' ? ' selected' : ''}>N/A</option>
        </select>
      </div>`;
    })
    .join('\n      ');

  return `<div class="checkbox-group">
      ${rows}
    </div>`;
}

/**
 * Render a table field as an HTML table.
 * Currently read-only display; editing requires more complex UI.
 */
function renderTableInput(
  field: TableField,
  value: TableValue | undefined,
  _disabledAttr: string,
): string {
  const rows = value?.rows ?? [];

  if (rows.length === 0) {
    return '<div class="field-help">(no data)</div>';
  }

  // Build header row
  const headerHtml = field.columns.map((col) => `<th>${escapeHtml(col.label)}</th>`).join('');

  // Build data rows
  const dataRowsHtml = rows
    .map((row) => {
      const cellsHtml = field.columns
        .map((col) => {
          const cell = row[col.id];
          let cellValue = '';
          if (cell?.state === 'answered' && cell.value !== undefined && cell.value !== null) {
            cellValue = String(cell.value);
          } else if (cell?.state === 'skipped') {
            cellValue = cell.reason ? `[skipped: ${cell.reason}]` : '[skipped]';
          } else if (cell?.state === 'aborted') {
            cellValue = cell.reason ? `[aborted: ${cell.reason}]` : '[aborted]';
          }
          return `<td>${escapeHtml(cellValue)}</td>`;
        })
        .join('');
      return `<tr>${cellsHtml}</tr>`;
    })
    .join('\n        ');

  return `<div class="table-container">
      <table class="data-table">
        <thead>
          <tr>${headerHtml}</tr>
        </thead>
        <tbody>
          ${dataRowsHtml}
        </tbody>
      </table>
      <div class="field-help">(table fields are currently read-only in the web UI)</div>
    </div>`;
}

// escapeHtml, formatDuration, formatTokens imported from and re-exported via render/renderUtils.ts
export { escapeHtml, formatDuration, formatTokens } from '../../render/renderUtils.js';

// =============================================================================
// Read-only Renderers for non-form file types
// =============================================================================

/** Common styles for read-only viewers */
const READ_ONLY_STYLES = `
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      line-height: 1.6;
      max-width: 900px;
      margin: 0 auto;
      padding: 2rem;
      background: #f8f9fa;
      color: #212529;
    }
    h1 { color: #495057; border-bottom: 2px solid #dee2e6; padding-bottom: 0.5rem; font-size: 1.5rem; }
    .content {
      background: white;
      border-radius: 8px;
      padding: 1.5rem;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
    }
    pre {
      background: #f8f9fa;
      color: #24292e;
      padding: 1rem;
      border-radius: 6px;
      border: 1px solid #e1e4e8;
      overflow-x: auto;
      font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
      font-size: 0.9rem;
      line-height: 1.5;
    }
    /* Light theme syntax highlighting */
    .syn-key { color: #005cc5; }
    .syn-string { color: #22863a; }
    .syn-number { color: #005cc5; }
    .syn-bool { color: #d73a49; }
    .syn-null { color: #d73a49; }
    .syn-comment { color: #6a737d; font-style: italic; }
    .badge {
      font-size: 0.75rem;
      padding: 0.2rem 0.5rem;
      background: #e9ecef;
      border-radius: 4px;
      color: #6c757d;
      margin-left: 0.75rem;
      font-weight: normal;
    }
`;

/**
 * Render markdown content as read-only HTML.
 * Simple rendering without full markdown parsing.
 */
function renderMarkdownHtml(content: string, filename: string): string {
  // Simple markdown-to-html conversion (headers and paragraphs)
  const lines = content.split('\n');
  let html = '';
  let inParagraph = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('# ')) {
      if (inParagraph) {
        html += '</p>';
        inParagraph = false;
      }
      html += `<h2>${escapeHtml(trimmed.slice(2))}</h2>`;
    } else if (trimmed.startsWith('## ')) {
      if (inParagraph) {
        html += '</p>';
        inParagraph = false;
      }
      html += `<h3>${escapeHtml(trimmed.slice(3))}</h3>`;
    } else if (trimmed.startsWith('### ')) {
      if (inParagraph) {
        html += '</p>';
        inParagraph = false;
      }
      html += `<h4>${escapeHtml(trimmed.slice(4))}</h4>`;
    } else if (trimmed === '') {
      if (inParagraph) {
        html += '</p>';
        inParagraph = false;
      }
    } else {
      if (!inParagraph) {
        html += '<p>';
        inParagraph = true;
      } else {
        html += '<br>';
      }
      html += escapeHtml(trimmed);
    }
  }

  if (inParagraph) {
    html += '</p>';
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(filename)} - Markform Viewer</title>
  <style>${READ_ONLY_STYLES}
    h2 { color: #495057; font-size: 1.3rem; margin-top: 1.5rem; }
    h3 { color: #6c757d; font-size: 1.1rem; margin-top: 1.25rem; }
    h4 { color: #6c757d; font-size: 1rem; margin-top: 1rem; }
    p { margin: 0.75rem 0; }
  </style>
</head>
<body>
  <h1>${escapeHtml(filename)}<span class="badge">Markdown</span></h1>
  <div class="content">
    ${html}
  </div>
</body>
</html>`;
}

/**
 * Render YAML content with syntax highlighting.
 */
function renderYamlHtml(content: string, filename: string): string {
  // YAML syntax highlighting using CSS classes
  const highlighted = content
    .split('\n')
    .map((line) => {
      // Highlight comments
      if (line.trim().startsWith('#')) {
        return `<span class="syn-comment">${escapeHtml(line)}</span>`;
      }
      // Highlight keys (before colon)
      const colonIndex = line.indexOf(':');
      if (colonIndex > 0 && !line.trim().startsWith('-')) {
        const key = escapeHtml(line.slice(0, colonIndex));
        const afterColon = line.slice(colonIndex + 1).trim();
        const colonAndSpace = escapeHtml(line.slice(colonIndex, colonIndex + 1));
        // Highlight the value based on type
        if (afterColon === '') {
          return `<span class="syn-key">${key}</span>${colonAndSpace}`;
        }
        const valueStart = line.indexOf(afterColon, colonIndex);
        const beforeValue = escapeHtml(line.slice(colonIndex, valueStart));
        const value = highlightYamlValue(afterColon);
        return `<span class="syn-key">${key}</span>${beforeValue}${value}`;
      }
      // List items
      if (line.trim().startsWith('-')) {
        const dashIndex = line.indexOf('-');
        const beforeDash = escapeHtml(line.slice(0, dashIndex));
        const afterDash = line.slice(dashIndex + 1).trim();
        if (afterDash === '') {
          return `${beforeDash}-`;
        }
        return `${beforeDash}- ${highlightYamlValue(afterDash)}`;
      }
      return escapeHtml(line);
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(filename)} - Markform Viewer</title>
  <style>${READ_ONLY_STYLES}</style>
</head>
<body>
  <h1>${escapeHtml(filename)}<span class="badge">YAML</span></h1>
  <div class="content">
    <pre>${highlighted}</pre>
  </div>
</body>
</html>`;
}

/**
 * Render JSON content with syntax highlighting and formatting.
 */
function renderJsonHtml(content: string, filename: string): string {
  // Try to pretty-print JSON
  let formatted: string;
  try {
    const parsed = JSON.parse(content) as unknown;
    formatted = JSON.stringify(parsed, null, 2);
  } catch {
    formatted = content;
  }

  // JSON syntax highlighting using CSS classes
  const highlighted = formatted
    .replace(/"([^"]+)":/g, '<span class="syn-key">"$1"</span>:')
    .replace(/: "([^"]*)"/g, ': <span class="syn-string">"$1"</span>')
    .replace(/: (-?\d+\.?\d*)/g, ': <span class="syn-number">$1</span>')
    .replace(/: (true|false)/g, ': <span class="syn-bool">$1</span>')
    .replace(/: (null)/g, ': <span class="syn-null">$1</span>');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(filename)} - Markform Viewer</title>
  <style>${READ_ONLY_STYLES}</style>
</head>
<body>
  <h1>${escapeHtml(filename)}<span class="badge">JSON</span></h1>
  <div class="content">
    <pre>${highlighted}</pre>
  </div>
</body>
</html>`;
}

/**
 * Render plain text content.
 */
function renderPlainTextHtml(content: string, filename: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(filename)} - Markform Viewer</title>
  <style>${READ_ONLY_STYLES}</style>
</head>
<body>
  <h1>${escapeHtml(filename)}<span class="badge">Text</span></h1>
  <div class="content">
    <pre>${escapeHtml(content)}</pre>
  </div>
</body>
</html>`;
}

// Content-only renderers moved to render/contentRenderers.ts
export {
  renderViewContent,
  renderSourceContent,
  renderMarkdownContent,
  renderYamlContent,
  renderJsonContent,
} from '../../render/contentRenderers.js';

// Fill record renderer moved to render/fillRecordRenderer.ts
// Re-export for backward compatibility.
export { renderFillRecordContent, FILL_RECORD_STYLES } from '../../render/fillRecordRenderer.js';
