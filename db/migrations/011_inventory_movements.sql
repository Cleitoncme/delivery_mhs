CREATE TABLE inventory_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL,
  product_id uuid,
  option_id uuid,
  quantity_delta integer NOT NULL CHECK (quantity_delta <> 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(product_id, option_id) = 1),
  FOREIGN KEY (order_id, tenant_id) REFERENCES orders (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id),
  FOREIGN KEY (option_id, tenant_id) REFERENCES product_options (id, tenant_id)
);

CREATE INDEX inventory_movements_order_idx
  ON inventory_movements (tenant_id, order_id);
