-- Keep the option label even after a variant is renamed or removed.
ALTER TABLE order_items ADD COLUMN variant_title TEXT;

-- Avoid starving the next cron batch if a provider is temporarily unavailable.
ALTER TABLE orders ADD COLUMN payment_check_after TEXT;

-- The provider_id can be a checkout session. The capture itself must not
-- settle two different orders, even when their checkout IDs differ.
CREATE INDEX idx_payment_capture_lookup
ON payment_transactions(plugin_id, json_extract(metadata_json, '$.providerTransactionId'))
WHERE status IN ('succeeded', 'requires_review') AND json_valid(metadata_json);

-- Validate inside the D1 write transaction. A competing return can commit
-- after the API reads the remaining quantity but before it writes the batch.
CREATE TRIGGER order_return_item_guard
BEFORE INSERT ON order_return_items
BEGIN
  SELECT RAISE(ABORT, 'return_not_fulfilled') WHERE NOT EXISTS (
    SELECT 1 FROM order_returns r JOIN orders o ON o.id = r.order_id
    JOIN order_items i ON i.order_id = o.id
    WHERE r.id = NEW.return_id AND i.id = NEW.order_item_id
      AND o.status IN ('shipped', 'completed') AND o.restocked_at IS NULL
      AND i.product_id IS NEW.product_id AND i.variant_id IS NEW.variant_id
  );
  SELECT RAISE(ABORT, 'return_quantity_exceeded')
  WHERE NEW.quantity + COALESCE((
    SELECT SUM(quantity) FROM order_return_items WHERE order_item_id = NEW.order_item_id
  ), 0) > (SELECT quantity FROM order_items WHERE id = NEW.order_item_id);
  SELECT RAISE(ABORT, 'return_restock_unavailable') WHERE EXISTS (
    SELECT 1 FROM order_returns r WHERE r.id = NEW.return_id AND r.restock = 1
      AND NOT EXISTS (
        SELECT 1 FROM inventory_movements m
        WHERE m.reference_type = 'order' AND m.reference_id = r.order_id AND m.reason = 'sale'
          AND m.product_id = NEW.product_id AND m.variant_id IS NEW.variant_id
          AND (NEW.variant_id IS NULL OR EXISTS (
            SELECT 1 FROM product_variants v WHERE v.id = NEW.variant_id AND v.product_id = NEW.product_id
          ))
      )
  );
END;

-- A single-currency catalog cannot safely relabel amounts. The zero-cost
-- default shipping rate and percentage-only discounts are currency-neutral.
CREATE TRIGGER store_currency_guard
BEFORE UPDATE OF value ON store_settings
WHEN OLD.key = 'store.currency' AND upper(OLD.value) <> upper(NEW.value)
BEGIN
  SELECT RAISE(ABORT, 'currency_in_use') WHERE
    EXISTS (SELECT 1 FROM products)
    OR EXISTS (SELECT 1 FROM cart_items)
    OR EXISTS (SELECT 1 FROM shipping_rates WHERE price_cents <> 0 OR min_order_cents <> 0
               OR max_order_cents > 0 OR free_over_cents > 0)
    OR EXISTS (SELECT 1 FROM coupons WHERE type = 'fixed' OR min_subtotal_cents <> 0);
END;

-- Check the opposite race too. A price may have been parsed before another
-- request changed the currency of an empty store. Inserting an expected
-- currency into this view validates the entire write batch without storing it.
CREATE VIEW price_currency AS
SELECT upper(value) AS currency FROM store_settings WHERE key = 'store.currency';

CREATE TRIGGER verify_price_currency
INSTEAD OF INSERT ON price_currency
BEGIN
  SELECT RAISE(ABORT, 'currency_mismatch')
  WHERE EXISTS (SELECT 1 FROM price_currency WHERE currency <> upper(NEW.currency));
END;

-- Historical orders keep their original currency. The compatibility column
-- holds net receipts in the current store currency only.
CREATE VIEW customer_receipts AS
SELECT customer_id, currency, total_cents - refunded_cents AS net_cents
FROM orders WHERE payment_status IN ('paid', 'partially_refunded', 'refunded');

UPDATE customers SET total_spent_cents = COALESCE((
  SELECT SUM(net_cents) FROM customer_receipts WHERE customer_id = customers.id
    AND currency = COALESCE((SELECT upper(value) FROM store_settings WHERE key = 'store.currency'), 'USD')
), 0);

CREATE TRIGGER customer_spend_on_payment
AFTER UPDATE OF payment_status, refunded_cents ON orders
WHEN NEW.customer_id IS NOT NULL AND
  (NEW.payment_status <> OLD.payment_status OR NEW.refunded_cents <> OLD.refunded_cents)
BEGIN
  UPDATE customers SET total_spent_cents = COALESCE((
    SELECT SUM(net_cents) FROM customer_receipts WHERE customer_id = NEW.customer_id
      AND currency = COALESCE((SELECT upper(value) FROM store_settings WHERE key = 'store.currency'), 'USD')
  ), 0), updated_at = NEW.updated_at WHERE id = NEW.customer_id;
END;

CREATE TRIGGER customer_spend_on_currency_change
AFTER UPDATE OF value ON store_settings
WHEN OLD.key = 'store.currency' AND upper(OLD.value) <> upper(NEW.value)
BEGIN
  UPDATE customers SET total_spent_cents = COALESCE((
    SELECT SUM(net_cents) FROM customer_receipts WHERE customer_id = customers.id AND currency = upper(NEW.value)
  ), 0);
END;
