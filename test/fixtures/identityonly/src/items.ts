import { Router } from 'express';

// Nothing on any of these lines. Whether they are checked is decided entirely by what
// was registered above them in `app.ts`.
export const itemsRouter = Router();

// Reads the query string, so it is not a fixed reply: a `GET` that answers everyone with
// the same literal is open on purpose since Week 2, and this fixture is about the doors
// App Atlas cannot vouch for.
itemsRouter.get('/', (req, res) => res.json({ page: req.query.page ?? 1 }));
itemsRouter.post('/', (_req, res) => res.json({}));
itemsRouter.delete('/:pk', (_req, res) => res.json({}));
