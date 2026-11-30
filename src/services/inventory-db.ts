import type { PoolClient } from "pg";

type InventoryItem = { kind: "product" | "option"; id: string };

export async function moveInventory(
  client: PoolClient,
  tenantId: string,
  orderId: string,
  item: InventoryItem,
  delta: number,
) {
  const statement = item.kind === "product"
    ? "UPDATE products SET stock_quantity=stock_quantity+$1, updated_at=now() WHERE tenant_id=$2 AND id=$3 AND stock_quantity IS NOT NULL"
    : "UPDATE product_options SET stock_quantity=stock_quantity+$1 WHERE tenant_id=$2 AND id=$3 AND stock_quantity IS NOT NULL";
  const result = await client.query(statement, [delta, tenantId, item.id]);
  if (result.rowCount)
    await client.query(
      `INSERT INTO inventory_movements (tenant_id,order_id,product_id,option_id,quantity_delta)
       VALUES ($1,$2,$3,$4,$5)`,
      [tenantId, orderId, item.kind === "product" ? item.id : null,
        item.kind === "option" ? item.id : null, delta],
    );
}

export async function restoreNewOrderInventory(
  client: PoolClient,
  tenantId: string,
  orderId: string,
) {
  const debits = await client.query<{
    product_id: string | null;
    option_id: string;
    quantity_delta: number;
  }>(
    `SELECT product_id,option_id,quantity_delta FROM inventory_movements
     WHERE tenant_id=$1 AND order_id=$2 AND quantity_delta<0
     ORDER BY product_id NULLS LAST, option_id`,
    [tenantId, orderId],
  );
  for (const debit of debits.rows) {
    const item: InventoryItem = debit.product_id
      ? { kind: "product", id: debit.product_id }
      : { kind: "option", id: debit.option_id };
    await moveInventory(client, tenantId, orderId, item, -debit.quantity_delta);
  }
}
