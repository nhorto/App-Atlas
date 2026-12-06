/** @fileoverview Gives each part of the workshop a Hono app with its own route table. */
import { OpenAPIHono as Router } from '@hono/zod-openapi';

/** Creates an empty app whose routes can describe themselves. */
export const makeRouter = () => new Router();
