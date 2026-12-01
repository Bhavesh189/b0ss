/**
 * Request validation with zod.
 *
 * `validate({ body, query, params })` parses each part and replaces it with the
 * parsed value, so handlers only ever see clean, typed input. Failures become
 * `400 validation` with the first offending field in `details.field`.
 */
import { errors } from '../lib/errors.js';

export function validate(schemas) {
  return (req, _res, next) => {
    try {
      for (const part of ['params', 'query', 'body']) {
        if (!schemas[part]) continue;
        const result = schemas[part].safeParse(req[part] ?? {});
        if (!result.success) {
          const issue = result.error.issues[0];
          const field = issue.path.join('.') || part;
          throw errors.validation(/received undefined|Required/.test(issue.message) ? `${field} is required` : `${field}: ${issue.message}`, {
            field,
          });
        }
        // Express 5-style getters may be read-only; define the parsed value instead.
        Object.defineProperty(req, part, { value: result.data, writable: true, configurable: true });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
