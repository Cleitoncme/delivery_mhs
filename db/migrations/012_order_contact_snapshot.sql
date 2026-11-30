ALTER TABLE orders
  ADD COLUMN customer_name varchar(100),
  ADD COLUMN customer_phone varchar(30),
  ADD COLUMN customer_email varchar(254),
  ADD COLUMN delivery_address_snapshot jsonb,
  ADD COLUMN request_hash char(64);

UPDATE orders o
SET customer_name=c.name, customer_phone=c.phone, customer_email=c.email
FROM customers c
WHERE c.id=o.customer_id AND c.tenant_id=o.tenant_id;

UPDATE orders o
SET delivery_address_snapshot=jsonb_build_object(
  'street',a.street,'number',a.number,'complement',a.complement,
  'neighborhood',a.neighborhood,'city',a.city,'state',a.state,
  'zipCode',a.zip_code,'reference',a.reference
)
FROM addresses a
WHERE a.id=o.address_id AND a.tenant_id=o.tenant_id;

ALTER TABLE orders
  ALTER COLUMN customer_name SET NOT NULL,
  ALTER COLUMN customer_phone SET NOT NULL;
