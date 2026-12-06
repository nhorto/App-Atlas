export class UnauthorizedError extends Error { constructor(m = 'Unauthorized') { super(m); this.name = 'UnauthorizedError'; } }
export function sendError(res: any, status: number, message: string) { return res.status(status).json({ error: message }); }
