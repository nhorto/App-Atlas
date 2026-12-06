/** Stops a caller without a bearer token. */
export const authenticate = (db) => async (req, res, next) => {
  const token = req.headers.authorization;
  if (!token) return res.status(401).json({ error: 'Missing bearer token' });
  req.user = await db.session.findFirst({ where: { token } });
  next();
};
