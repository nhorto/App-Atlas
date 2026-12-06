import { db } from '../db.js';

/** Named handler in another file: places an order. */
export async function createOrder(req, res) {
  const order = await db.order.create({ data: { item: req.body.item } });
  res.status(201).json(order);
}

/** Named handler: lists one customer's orders, picked by the address. */
export async function ordersFor(req, res) {
  const orders = await db.order.findMany({ where: { customerId: req.params.customerId } });
  res.json(orders);
}
