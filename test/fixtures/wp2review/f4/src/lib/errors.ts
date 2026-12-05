import { NextResponse } from 'next/server';
export function errorResponse(message: string, status: number) { return NextResponse.json({ error: message }, { status }); }
export class UnauthorizedError extends Error { constructor(m = 'Unauthorized') { super(m); this.name = 'UnauthorizedError'; } }
