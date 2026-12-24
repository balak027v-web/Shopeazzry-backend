BEGIN;
CREATE TABLE shopeazzy.admin_products (
 sku bigint PRIMARY KEY REFERENCES shopeazzy.inventory(sku),
 name text NOT NULL, unit text NOT NULL, cat text NOT NULL,
 price bigint NOT NULL CHECK(price>0), mrp bigint NOT NULL CHECK(mrp>=price)
);
CREATE UNIQUE INDEX admin_product_name_unit ON shopeazzy.admin_products(lower(name),lower(unit));
COMMIT;
