import crypto from "node:crypto";

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Not found") {
    super(404, message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, message, details);
    this.name = "ConflictError";
  }
}

export function newId(prefix: string, bytes = 8): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString("hex")}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
    .replace(/-+$/g, "");
  return slug || "task";
}

export function firstLine(text: string, max = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).trimEnd()}…`;
}

export function asString(value: unknown, name: string, options: { required?: boolean; max?: number } = {}): string | undefined {
  if (value === undefined || value === null) {
    if (options.required) throw new AppError(400, `${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new AppError(400, `${name} must be a string`);
  const trimmed = value.trim();
  if (options.required && trimmed === "") throw new AppError(400, `${name} is required`);
  if (options.max && trimmed.length > options.max) throw new AppError(400, `${name} is longer than ${options.max} characters`);
  return value;
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}
