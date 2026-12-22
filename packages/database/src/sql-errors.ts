export interface PgErrorLike {
  code?: string;
  constraint?: string;
  detail?: string;
  message?: string;
}

export function asPgError(error: unknown): PgErrorLike | null {
  if (typeof error !== "object" || error === null) return null;
  return error as PgErrorLike;
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const pgError = asPgError(error);
  if (!pgError || pgError.code !== "23505") return false;
  if (!constraint) return true;
  return pgError.constraint === constraint;
}

export function isForeignKeyViolation(error: unknown, constraint?: string): boolean {
  const pgError = asPgError(error);
  if (!pgError || pgError.code !== "23503") return false;
  if (!constraint) return true;
  return pgError.constraint === constraint;
}

export function isCheckViolation(error: unknown, constraint?: string): boolean {
  const pgError = asPgError(error);
  if (!pgError || pgError.code !== "23514") return false;
  if (!constraint) return true;
  return pgError.constraint === constraint;
}
