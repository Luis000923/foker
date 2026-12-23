import _ from 'lodash';

export async function GET() {
  const orders = await db.order.findMany();
  for (const order of orders) {
    order.user = await db.user.findUnique({ where: { id: order.userId } });
  }
  return Response.json(_.sortBy(orders, 'id'));
}
