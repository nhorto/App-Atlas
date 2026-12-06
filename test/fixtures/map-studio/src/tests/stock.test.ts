/** @fileoverview Exercises the public list of postcard designs. */
import { stockList } from '../stock';
if (stockList().length === 0) throw new Error('The design list is empty');
