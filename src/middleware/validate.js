import { AppError } from './error.js';

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

// Validate req.body with a Zod schema and store parsed result on req.validatedBody
export function validateBody(schema) {
  return function validateBodyMiddleware(req, res, next) {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return next(
        new AppError(
          400,
          'VALIDATION_ERROR',
          'Request body validation failed.',
          formatZodIssues(parsed.error)
        )
      );
    }
    req.validatedBody = parsed.data;
    next();
  };
}

// Validate req.query with a Zod schema
export function validateQuery(schema) {
  return function validateQueryMiddleware(req, res, next) {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) {
      return next(
        new AppError(
          400,
          'VALIDATION_ERROR',
          'Query parameter validation failed.',
          formatZodIssues(parsed.error)
        )
      );
    }
    req.validatedQuery = parsed.data;
    next();
  };
}

// Validate req.params with a Zod schema
export function validateParams(schema) {
  return function validateParamsMiddleware(req, res, next) {
    const parsed = schema.safeParse(req.params);
    if (!parsed.success) {
      return next(
        new AppError(
          400,
          'VALIDATION_ERROR',
          'Route parameter validation failed.',
          formatZodIssues(parsed.error)
        )
      );
    }
    req.validatedParams = parsed.data;
    next();
  };
}
