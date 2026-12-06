// Wrap async route handlers so errors reach the error middleware.
export const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** A wrapper App Atlas cannot see into by name: it may decide who gets in. */
export const withAccount = (fn) => async (req, res, next) => {
  if (!req.headers['x-account']) return res.status(400).json({ error: 'which account?' });
  return fn(req, res, next);
};
