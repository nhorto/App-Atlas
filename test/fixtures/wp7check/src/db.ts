/** @fileoverview The database client every handler in this fixture uses. */
import { PrismaClient } from '@prisma/client';
export const db = new PrismaClient();
