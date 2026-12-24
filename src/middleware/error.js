// Consistent error class so every route throws the same JSON shape:
// { error: { code, message, details } }
export class AppError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function sendError(res, statusCode, code, message, details = null) {
  return res.status(statusCode).json({
    error: {
      code,
      message,
      details,
    },
  });
}

export function notFoundHandler(req, res) {
  return sendError(
    res,
    404,
    'NOT_FOUND',
    `Route not found: ${req.method} ${req.originalUrl}`
  );
}

// Express 5 automatically forwards rejected async route promises here
export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  if (err instanceof AppError) {
    return sendError(res, err.statusCode, err.code, err.message, err.details);
  }

  // Invalid JSON body from express.json()
  if (err?.type === 'entity.parse.failed') {
    return sendError(res, 400, 'INVALID_JSON', 'Request body contains invalid JSON.');
  }

  // PostgreSQL invalid UUID syntax
  if (err?.code === '22P02') {
    return sendError(res, 400, 'INVALID_ID', 'Invalid identifier format.');
  }

  // PostgreSQL unique constraint violation
  if (err?.code === '23505') {
    return sendError(
      res,
      409,
      'CONFLICT',
      'Resource already exists or conflicts with current state.',
      err.detail || null
    );
  }

  console.error('[errorHandler]', err);
  return sendError(
    res,
    500,
    'INTERNAL_SERVER_ERROR',
    'An unexpected error occurred.'
  );
}
